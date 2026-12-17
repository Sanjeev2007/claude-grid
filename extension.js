const vscode = require("vscode");
const os = require("os");
const fs = require("fs");
const path = require("path");
const cp = require("child_process");
const crypto = require("crypto");

/** Terminals we opened, so "Close All" only touches ours. */
const owned = new Set();

/**
 * `owned` holds live Terminal objects, which are lost on window reload. VS Code
 * restores the terminals themselves, so we persist their names to workspace
 * state and re-adopt the matching restored terminals on activation — otherwise
 * "Close all" / "Rearrange" would treat everything as gone after a reload.
 */
let extContext = null;
const OWNED_KEY = "claudeTerminals.ownedNames";
const PIDS_KEY = "claudeTerminals.ownedPids";
/** Terminals we create are named "Codex 1" or "Claude 1" — stable patterns. */
const AGENT_NAME_RE = /^(?:Codex|Claude) \d+$/i;
/** Names we owned pre-reload but haven't matched to a restored terminal yet. */
let restorePending = new Set();
/** Process ids we owned pre-reload — stable across a window reload (same pty). */
let restorePendingPids = new Set();
/** True while the extension host is tearing down, so we don't persist [] then. */
let deactivating = false;
/** True while closeAll() is disposing our terminals, so per-close auto-regrid stays quiet. */
let closingAll = false;
/** Debounce handle for re-tiling after a terminal is closed. */
let autoRegridTimer = null;
/**
 * Per-terminal timestamp of the last "finished" notification, so a burst of
 * bells (Claude re-rings, or the TUI repaints) collapses into a single banner.
 */
const lastNotified = new Map();
const { TurnTimer, uuidV7Time, msUntilAlert } = require("./src/turnTimer");
/** When each agent's current turn started, so quick turns don't alert. */
const turnTimer = new TurnTimer();
/** terminal → timer for a "needs input" alert held until its turn is long enough. */
const heldAlerts = new Map();

/**
 * The terminal that most recently finished, so that when this window regains
 * focus (e.g. the user clicked the notification and VS Code came forward) we can
 * jump straight to it. macOS can't target a window/terminal for us, so the
 * extension reveals it itself — and only in the window that actually owns it.
 */
let pendingReveal = null; // { terminal, at }
/** Ignore a stale pending reveal so an old finish can't hijack a later focus. */
const REVEAL_TTL_MS = 10 * 60 * 1000;

/**
 * Save the identity of the terminals we currently own for post-reload recovery:
 * both their names and their process ids. On a window reload VS Code reconnects
 * the same pty, so the persisted pid still matches even when the `claude` TUI
 * has since overwritten the terminal's title — which the name alone would miss.
 */
async function persistOwnedNames() {
  if (!extContext) return;
  const terminals = Array.from(owned);
  // A bare shell name ("zsh": a restored tab, or an agent we detected rather
  // than launched) would make tryAdopt claim every "zsh" tab after a reload;
  // those terminals are re-found by pid instead.
  const names = terminals.map((t) => t.name).filter((n) => !terminalTitle.isShellTitle(n));
  const pids = (
    await Promise.all(terminals.map((t) => t.processId.catch(() => undefined)))
  ).filter((pid) => typeof pid === "number");
  extContext.workspaceState.update(OWNED_KEY, names);
  extContext.workspaceState.update(PIDS_KEY, pids);
}

/**
 * If a restored terminal is one we owned before a reload, re-adopt it (once).
 * We match on any of: the agent id we put in its env at launch (survives an app
 * restart that renamed the tab "zsh" and revived the pty with a new process), a
 * name we persisted, our "Claude N" naming pattern, or a process id we persisted.
 */
async function tryAdopt(terminal) {
  if (!terminal || owned.has(terminal)) return;
  const agentId = envAgentId(terminal);
  let match =
    !!agentId || restorePending.has(terminal.name) || AGENT_NAME_RE.test(terminal.name);
  if (!match && restorePendingPids.size > 0) {
    const pid = await Promise.resolve(terminal.processId).catch(() => undefined);
    if (typeof pid === "number" && restorePendingPids.has(pid)) match = true;
  }
  if (match && !owned.has(terminal)) {
    restorePending.delete(terminal.name);
    owned.add(terminal);
    // Re-map the id so hook events route here again after the restart.
    if (agentId) registerAgent(terminal, agentId);
    // A tab showing the bare shell is a revived pty whose agent is gone; a new
    // agent title, hook event or launch flips it back (see trackTerminalTitle).
    if (terminalTitle.isShellTitle(terminal.name)) setRunningStatus(terminal, "exited");
    else runningView.scheduleRefresh();
  }
}

/**
 * On activation, reclaim ownership of terminals VS Code restored across a
 * reload by matching them against the names and process ids we persisted. Late-
 * restored terminals are caught by the onDidOpenTerminal handler in activate.
 */
async function adoptRestoredTerminals() {
  if (!extContext) return;
  const names = extContext.workspaceState.get(OWNED_KEY, []);
  const pids = extContext.workspaceState.get(PIDS_KEY, []);
  restorePending = new Set(Array.isArray(names) ? names : []);
  restorePendingPids = new Set(Array.isArray(pids) ? pids : []);
  await Promise.all(vscode.window.terminals.map((t) => tryAdopt(t)));
}

/**
 * Cross-window handoff file. When a preset asks for more terminals than fit
 * comfortably in one window, the current window writes the overflow specs here
 * and opens a second window; that window's copy of the extension reads this on
 * startup and opens its share. Each window only ever grids its own terminals.
 */
/**
 * Editor-app namespace for every file this extension drops in tmpdir. VS Code,
 * Insiders and Cursor share one tmpdir, and a copy of this extension can be
 * installed in each — without a namespace a Cursor preset's overflow specs can
 * be claimed by a VS Code window (and a `+` routed to one), so terminals land
 * in the wrong app and focus jumps out from under you.
 */
const APP_KEY = String(vscode.env.appName || "editor")
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, "-")
  .replace(/^-|-$/g, "");
const SPILL_FILE = path.join(
  os.tmpdir(),
  `claude-terminals-${APP_KEY}-spill.json`
);
const SPILL_TTL_MS = 90000;

// --- Cross-window overflow routing -----------------------------------------
// Each window advertises itself with a heartbeat file and receives terminals
// via message files, both in tmpdir. When the + button is pressed in a window
// already at the spillover threshold, the new terminal is routed to another
// window (the newest one on the same project that still has room) instead of
// crowding this one; if none has room, a fresh window is opened to take it.
// This lets you keep pressing + in the main sidebar while each overflow lands
// and re-tiles in the extra window. File-per-window/-message avoids write races.
const HB_PREFIX = `claude-terminals-${APP_KEY}-hb-`;
const MSG_PREFIX = `claude-terminals-${APP_KEY}-msg-`;
const HB_TTL_MS = 6000; // a heartbeat older than this ⇒ that window is gone
const MSG_TTL_MS = 90000; // orphaned messages older than this get reaped
const PENDING_TTL_MS = 20000; // trust a just-opened window this long pre-heartbeat
/** This window's id (may be reassigned from a spill payload on startup). */
let WIN_ID = null;
/** Creation order — newer windows sort later, so we fill the newest with room. */
let WIN_ORDER = 0;
/** Disambiguates messages sent within the same millisecond. */
let msgSeq = 0;
/** Guards against two inbox drains running at once (each re-tiles the layout). */
let processingInbox = false;
/** A window we just opened but whose heartbeat isn't up yet: { winId, folder, queued, since }. */
let pendingOverflow = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Editor groups in stable left-to-right / top-to-bottom order. */
function sortedGroups() {
  return vscode.window.tabGroups.all
    .slice()
    .sort((a, b) => (a.viewColumn || 0) - (b.viewColumn || 0));
}

/**
 * Whether a tab is a terminal editor. `vscode.TabInputTerminal` is absent on
 * some VS Code forks, and `x instanceof undefined` throws, so check it exists.
 */
function isTerminalTab(tab) {
  return (
    typeof vscode.TabInputTerminal === "function" &&
    tab.input instanceof vscode.TabInputTerminal
  );
}

/** View type of our reader tiles (webview panels — see ReaderTile). */
const READER_VIEW_TYPE = "claudeTerminals.reader";

/**
 * Whether a tab is one of our reader tiles. Webview panels surface in tabGroups
 * as `TabInputWebview`, but the `viewType` VS Code reports there is internal and
 * PREFIXED (e.g. "mainThreadWebview-claudeTerminals.reader"), so match on the
 * suffix rather than equality. Guarded like isTerminalTab for forks lacking it.
 */
function isReaderTab(tab) {
  if (
    typeof vscode.TabInputWebview !== "function" ||
    !(tab.input instanceof vscode.TabInputWebview)
  ) {
    return false;
  }
  return String(tab.input.viewType || "").endsWith(READER_VIEW_TYPE);
}

/**
 * Whether a tab is one of "our tiles" for layout purposes: a terminal editor
 * (terminal mode) or a reader tile (reader mode). We deliberately accept BOTH
 * kinds regardless of the current mode — a window can hold tiles from before the
 * user flipped the Reader/Terminal switch, and treating either as foreign would
 * fold it behind a neighbour and merge two agents into one tile. In a pure
 * terminal-mode window there are no reader tabs, so this is exactly
 * isTerminalTab and terminal mode behaves as it always has.
 */
function isOurTileTab(tab) {
  return isTerminalTab(tab) || isReaderTab(tab);
}

/**
 * Does this host surface terminal *editors* through the `window.tabGroups` API?
 *
 * VS Code does. Cursor does not — the group holding a terminal reports no tabs
 * there. Every layout primitive below reads that model, so on such a host they
 * conclude the editor area is full of empty groups and close the very groups
 * holding the terminals: the terminals flash up, focus ping-pongs between them
 * as each group is reaped, `claude` is never sent (the staggered sendText comes
 * after tiling), and the emptied window closes itself — which reads as "Cursor
 * crashed" even though the app is still running.
 *
 * `null` until probed; a probe result of `false` disables the tab-driven steps.
 */
let tabModelSeesTerminals = null;

/** globalState key so a host's probe result survives into the next session. */
const TAB_MODEL_KEY = "claudeTerminals.tabModelSeesTerminals";
/** Whether this session has run its own probe (the stored value is only a hint,
 * so a fork that gains terminal-editor tabs isn't stuck with a stale verdict). */
let tabModelProbed = false;

/**
 * Set when a reader-only probe saw none of our reader tiles either (a host whose
 * tab model is blind to webviews too). Session-only: it says nothing about
 * terminal editors, so it never touches the remembered verdict.
 */
let readerTabsInvisible = false;

/** Panel terminals (reader agents) never show up as editor tabs, blind host or not. */
function isPanelTerminal(t) {
  const loc = t && t.creationOptions && t.creationOptions.location;
  return !!vscode.TerminalLocation && loc === vscode.TerminalLocation.Panel;
}

/**
 * Whether we own any agent that lives as a terminal EDITOR — the only kind a
 * blind host (Cursor) hides. Reader agents' terminals sit in the panel and are
 * represented in the grid by their tile, which the tab model does see.
 */
function ownsEditorTerminals() {
  for (const t of owned) {
    if (!tileForTerminal(t) && !isPanelTerminal(t)) return true;
  }
  return false;
}

/**
 * False only once a probe has proven the host hides what's in our grid. The
 * remembered "hides terminal editors" verdict only matters while terminal
 * editors of ours are actually open: a pure reader grid on Cursor is all
 * webview tabs, which it does report, so reaping/folding stay on for it.
 */
function tabModelUsable() {
  if (tabModelSeesTerminals === false && ownsEditorTerminals()) return false;
  if (readerTabsInvisible && !ownsEditorTerminals()) return false;
  return true;
}

/**
 * Probe with `expected` terminals known to be sitting in the editor area: if the
 * tab model can't see a single one, the tab-driven steps (the stale-handle tab
 * fallback, tab confirmations and the post-layout fix-up) are skipped from here
 * on and placeTiles trusts live handles alone. Retries a couple
 * of times so a tab that simply hasn't registered yet isn't misread as absent.
 */
async function probeTabModel(expected, editorTerminals) {
  if (!expected) return;
  if (editorTerminals == null) editorTerminals = expected;
  // A reader-only grid can't tell us whether terminal EDITORS are hidden, so it
  // never settles (or overwrites) the remembered verdict — it only checks the
  // tiles themselves are visible, for this session.
  const readerOnly = editorTerminals === 0;
  if (!readerOnly && tabModelProbed) return;
  let groups = [];
  let tabs = 0;
  let terminals = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    groups = vscode.window.tabGroups.all;
    tabs = groups.reduce((sum, g) => sum + g.tabs.length, 0);
    // The verdict about terminal editors must be earned by terminal tabs: in a
    // mixed grid, visible reader tiles would otherwise vouch for hidden ones.
    terminals = groups.reduce(
      (sum, g) => sum + g.tabs.filter(readerOnly ? isOurTileTab : isTerminalTab).length,
      0
    );
    if (terminals > 0) break;
    await sleep(150);
  }
  if (readerOnly) {
    readerTabsInvisible = terminals === 0;
    return;
  }
  tabModelSeesTerminals = terminals > 0;
  tabModelProbed = true;
  // Remember it: the layout helpers then behave correctly from the first click
  // of the next session, before any terminal exists to probe with.
  if (extContext) extContext.globalState.update(TAB_MODEL_KEY, tabModelSeesTerminals);
  console.warn(
    `Agent Grid: tab model probe on ${vscode.env.appName} — expected ` +
      `${expected} terminal editor(s); tabGroups reports ${groups.length} ` +
      `group(s), ${tabs} tab(s), ${terminals} terminal tab(s); ` +
      `TabInputTerminal ${
        typeof vscode.TabInputTerminal === "function" ? "present" : "MISSING"
      }. Tab-driven layout steps ${
        tabModelSeesTerminals ? "enabled" : "DISABLED for this host"
      }.`
  );
}

// --- Grid layout ------------------------------------------------------------
//
// Every layout is the same deterministic, O(N) sequence (see placeTiles):
// joinAllGroups → setEditorLayout(N) → for tiles 2..N "make it the active
// editor of group 1, moveActiveEditor to grid position k" → one focus change at
// the end. The old primitives (focusGroup walks, closeEmptyGroups,
// distributeOneTabPerGroup, the fold loop, the 5-pass reconcile) were
// heuristic convergence loops that hopped focus across every tile dozens of
// times per click — the "super fast continuous switching" on Rearrange.

/**
 * Layout runs are serialized through one promise chain: Rearrange, the spawn
 * layout, the debounced regrid after a close, "Reopen tile" and inbox spawns
 * used to interleave and undo each other's moves. While one runs, further
 * requests coalesce — only the LATEST queued one runs next (it reads the agents
 * it was given, which are the newest), and every superseded caller shares its
 * promise.
 */
let layoutRunning = false;
let layoutQueued = null; // { fn, promise, resolve, reject }

function makeLayoutJob(fn) {
  const job = { fn };
  job.promise = new Promise((resolve, reject) => {
    job.resolve = resolve;
    job.reject = reject;
  });
  return job;
}

function withLayoutLock(fn) {
  if (layoutRunning) {
    if (!layoutQueued) layoutQueued = makeLayoutJob(fn);
    else layoutQueued.fn = fn;
    return layoutQueued.promise;
  }
  layoutRunning = true;
  const job = makeLayoutJob(fn);
  drainLayoutQueue(job);
  return job.promise;
}

async function drainLayoutQueue(job) {
  while (job) {
    try {
      job.resolve(await job.fn());
    } catch (err) {
      job.reject(err);
    }
    job = layoutQueued;
    layoutQueued = null;
  }
  layoutRunning = false;
}

/** Poll `check` every 10ms for up to `ms`; resolves with whether it passed. */
async function waitUntil(check, ms) {
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      if (check()) return true;
    } catch (_) {}
    if (Date.now() >= deadline) return false;
    await sleep(10);
  }
}

/** viewColumn of the active editor group (1-based grid order), or 0. */
function activeGroupColumn() {
  const g = vscode.window.tabGroups.activeTabGroup;
  return (g && g.viewColumn) || 0;
}

/**
 * A layout handle for one grid cell. `reveal(preserveFocus)` brings it forward
 * IN ITS CURRENT GROUP. Never reveal(ViewColumn.One) here: reveals are async, so
 * when the tile was already active the check below passes at once, we move it,
 * and a late reveal(One) would yank it straight back into group 1;
 * `isActiveIn(col)` says whether it's now the active editor of group `col` —
 * moveActiveEditor moves whatever is active, so we never move on a guess;
 * `column()` is where it actually sits, or null when unknown.
 */
function readerGridTile(tile) {
  return {
    label: tile.name,
    terminal: tile.terminal,
    readerTile: tile,
    reveal(preserveFocus) {
      tile.panel.reveal(undefined, !!preserveFocus);
    },
    isActiveIn(col) {
      return !!tile.panel && tile.panel.active && tile.panel.viewColumn === col;
    },
    column() {
      return (tile.panel && tile.panel.viewColumn) || null;
    },
  };
}

function terminalGridTile(terminal) {
  // The terminal editor's tab is matched by label (the terminal's current
  // title, which `terminal.name` tracks) — only ever as a confirmation, never
  // as the sole signal, since a fork could decorate the label.
  const tabs = () => {
    const found = [];
    for (const g of vscode.window.tabGroups.all) {
      for (const tab of g.tabs) {
        if (isTerminalTab(tab) && tab.label === terminal.name) found.push({ g, tab });
      }
    }
    return found;
  };
  return {
    label: terminal.name,
    terminal,
    readerTile: null,
    reveal(preserveFocus) {
      terminal.show(!!preserveFocus);
    },
    isActiveIn(col, strict) {
      if (vscode.window.activeTerminal !== terminal) return false;
      // Blind host (Cursor ≤ some versions): the tab model can't confirm, so
      // the active-terminal signal is all we have.
      if (!tabModelUsable()) return true;
      if (activeGroupColumn() !== col) return false;
      const g = vscode.window.tabGroups.activeTabGroup;
      const tab = g && g.activeTab;
      if (!tab || !isTerminalTab(tab)) return false;
      return !strict || tab.label === terminal.name;
    },
    column() {
      if (!tabModelUsable()) return null;
      const found = tabs();
      return found.length === 1 ? found[0].g.viewColumn || null : null;
    },
  };
}

/**
 * The ordered cells to grid for `agents` (callers pass reused agents first):
 * a reader agent's tile panel, else its terminal editor. Dead terminals, panel
 * terminals with no tile, and tiles whose tab the user closed are skipped. Any
 * other owned agent, and any reader tile still showing (an ended session, or a
 * restored one not yet re-linked), is appended — a layout must never fold a
 * live tile of ours behind another one.
 */
function gridTiles(agents) {
  const seen = new Set();
  const tiles = [];
  for (const t of [...(agents || []), ...owned]) {
    if (!t || seen.has(t)) continue;
    seen.add(t);
    if (t.exitStatus !== undefined) continue;
    const tile = tileForTerminal(t);
    if (tile) {
      if (tile.panel && !tile.disposed) {
        seen.add(tile);
        tiles.push(readerGridTile(tile));
      }
    } else if (!isPanelTerminal(t)) {
      tiles.push(terminalGridTile(t));
    }
  }
  for (const tile of readerTiles) {
    if (!seen.has(tile) && tile.panel && !tile.disposed) tiles.push(readerGridTile(tile));
  }
  return tiles;
}

/** Index into `tiles` of the one the user is focused on, or -1. */
function focusedTileIndex(tiles) {
  const tile = activeTile();
  if (tile) return tiles.findIndex((x) => x.readerTile === tile);
  const g = vscode.window.tabGroups.activeTabGroup;
  const tab = g && g.activeTab;
  if (tabModelUsable() && !(tab && isTerminalTab(tab))) return -1;
  const term = vscode.window.activeTerminal;
  return term ? tiles.findIndex((x) => !x.readerTile && x.terminal === term) : -1;
}

const MOVE_TO = (cell) => ({ to: "position", by: "group", value: cell });

/**
 * The workbench's move-editor command. Its id is the bare "moveActiveEditor"
 * (MOVE_ACTIVE_EDITOR_COMMAND_ID in editorCommands.ts — same in VS Code and
 * Cursor), NOT "workbench.action.moveActiveEditor": that id doesn't exist, so
 * every move rejected with "command not found", placeTiles fell into its
 * catch and only the empty grid was imposed — N columns with every tile still
 * tabbed in group 1. `{to:"position", by:"group", value:k}` targets the k-th
 * group (1-based) in grid-appearance order.
 */
const MOVE_EDITOR_CMD = "moveActiveEditor";

/**
 * Make `tile` the active editor of group `col` (it must already live there),
 * then move it to grid position `cell`. Returns false — and moves nothing —
 * when we can't confirm it became active (e.g. its terminal was dragged to the
 * panel), so a foreign file or a neighbour is never moved by mistake.
 */
async function moveTileTo(tile, col, cell) {
  tile.reveal(false);
  let ok = await waitUntil(() => tile.isActiveIn(col, true), 250);
  if (!ok) ok = tile.isActiveIn(col, false); // label differs on this host
  if (!ok) return false;
  // Blind host: nothing confirmed the reveal finished, give it a beat.
  if (!tabModelUsable() && !tile.readerTile) await sleep(40);
  await vscode.commands.executeCommand(MOVE_EDITOR_CMD, MOVE_TO(cell));
  logGroups(`moved ${tile.label} → cell ${cell}`);
  return true;
}

/**
 * Tile `tiles` into a balanced grid, one per cell, in order. Foreign editors
 * (files, chats) end up tabbed behind tile 1 in group 1. Costs one join, one
 * setEditorLayout, one reveal + one move per tile after the first, and a final
 * focus restore — no loops over the group model, no focus walking.
 */
async function placeTiles(tiles) {
  const n = tiles.length;
  const prev = focusedTileIndex(tiles);
  const exec = (...args) => vscode.commands.executeCommand(...args);
  const placed = [{ tile: tiles[0], cell: 1 }];
  log(`layout: placing ${n} tile(s): ${tiles.map((t) => t.label).join(", ")}`);
  logGroups("before layout");
  try {
    await exec("workbench.action.joinAllGroups");
    logGroups("after joinAllGroups");
    if (n >= 2) await exec("vscode.setEditorLayout", buildGridLayout(n));
    logGroups(`after setEditorLayout(${n})`);
    let cell = 1;
    for (let k = 1; k < n; k++) {
      if (await moveTileTo(tiles[k], 1, cell + 1)) {
        cell++;
        placed.push({ tile: tiles[k], cell });
      } else {
        log(`layout: couldn't activate ${tiles[k].label} in group 1, skipped`);
      }
    }
    // A skipped tile leaves the trailing cells empty: re-cut the grid to what
    // was placed (the empties are last in grid order, so nothing real merges).
    if (cell < n && cell >= 2) await exec("vscode.setEditorLayout", buildGridLayout(cell));
    // Measure once. A cell that came out empty or doubled shows up as a tile
    // not sitting at its cell; move just those, once each — never loop.
    for (const p of placed) {
      const col = p.tile.column();
      if (col && col !== p.cell) {
        log(`layout: fix-up ${p.tile.label} ${col} → ${p.cell}`);
        await moveTileTo(p.tile, col, p.cell);
      }
    }
  } catch (err) {
    // joinAllGroups / moveActiveEditor missing or refused on this host: the old
    // behaviour — impose the grid once and trust it.
    console.error("Agent Grid: deterministic layout failed, falling back", err);
    log(`layout: FAILED (${(err && err.message) || err}); imposing the bare grid`);
    if (n >= 2) await exec("vscode.setEditorLayout", buildGridLayout(n));
  }
  // One focus change: tile 1 to the front of group 1 (behind it sit any
  // foreign tabs), then focus back to whichever tile had it, else tile 1.
  const target = prev >= 0 && placed.some((p) => p.tile === tiles[prev]) ? tiles[prev] : tiles[0];
  try {
    if (target !== tiles[0]) tiles[0].reveal(true);
    target.reveal(false);
  } catch (_) {}
  logGroups("after layout");
  return placed.length;
}

/**
 * Same algorithm driven purely by the tab model, for when we have no live
 * handles (after a reload `owned` is stale but the tiles survive as tabs) or
 * for "Grid all tabs". `isCell(tab)` picks the tabs that become cells; after
 * the join, the first such tab in group 1 stays as cell 1 and the second one is
 * activated by index and moved out, repeatedly.
 */
async function placeTabs(count, isCell) {
  const exec = (...args) => vscode.commands.executeCommand(...args);
  const secondCellIndex = () => {
    const g = sortedGroups()[0];
    if (!g) return -1;
    let seen = 0;
    for (let i = 0; i < g.tabs.length; i++) {
      if (isCell(g.tabs[i]) && seen++ === 1) return i;
    }
    return -1;
  };
  const moveSecondTo = async (cell) => {
    const idx = secondCellIndex();
    if (idx < 0) return false;
    await exec("workbench.action.focusFirstEditorGroup");
    await exec("workbench.action.openEditorAtIndex", idx);
    await exec(MOVE_EDITOR_CMD, MOVE_TO(cell));
    logGroups(`moved tab ${idx} of group 1 → cell ${cell}`);
    return true;
  };
  log(`layout: placing ${count} tab(s) via tab model`);
  logGroups("before tab layout");
  try {
    await exec("workbench.action.joinAllGroups");
    if (count < 2) return;
    await exec("vscode.setEditorLayout", buildGridLayout(count));
    logGroups(`after setEditorLayout(${count})`);
    let cell = 1;
    while (cell < count && (await moveSecondTo(cell + 1))) cell++; // ≤ count-1 moves
    if (cell < count && cell >= 2) await exec("vscode.setEditorLayout", buildGridLayout(cell));
    // Measure once: a cell left without a tile while group 1 still holds two
    // gets exactly one targeted move.
    const groups = sortedGroups();
    const empty = groups.findIndex((g, i) => i > 0 && !g.tabs.some(isCell));
    if (empty > 0) await moveSecondTo(empty + 1);
  } catch (err) {
    console.error("Agent Grid: deterministic tab layout failed, falling back", err);
    log(`layout: tab layout FAILED (${(err && err.message) || err}); imposing the bare grid`);
    if (count >= 2) await exec("vscode.setEditorLayout", buildGridLayout(count));
  }
  // Bring cell 1 to the front of group 1 (foreign tabs sit behind it).
  try {
    await exec("workbench.action.focusFirstEditorGroup");
    const g = sortedGroups()[0];
    const first = g ? g.tabs.findIndex(isCell) : -1;
    if (first >= 0) await exec("workbench.action.openEditorAtIndex", first);
  } catch (_) {}
  logGroups("after tab layout");
}

/**
 * Lay out our agents (`agents` in grid order, reused ones first; any other
 * live tile of ours is appended) as one tile per cell. Serialized and
 * coalesced via withLayoutLock. `min` tiles are required to do anything (a
 * lone tile after a close shouldn't fold the user's files into its group).
 * Falls back to the tab model when it shows more of our tiles than we hold
 * handles for — the stale-`owned`-after-reload case.
 */
function layoutAgents(agents, opts) {
  const min = (opts && opts.min) || 1;
  return withLayoutLock(async () => {
    if (deactivating || closingAll) return;
    const started = Date.now();
    const tiles = gridTiles(agents);
    // Only tabs that are recognisably OURS may outvote the live handles: a
    // foreign terminal editor (the user's own `claude`, titled after its
    // version, e.g. "2.1.312") used to count, so a fresh 2-agent preset took
    // this path and cut 3 cells. Foreign terminals stay tabbed behind tile 1.
    const tabTiles = tabModelUsable() ? ownTileTabCount() : 0;
    if (tabTiles > tiles.length) {
      if (tabTiles < min) return;
      await placeTabs(tabTiles, isOwnTileTab);
      log(`layout: ${tabTiles} tile(s) via tab model in ${Date.now() - started}ms`);
      return;
    }
    if (!tiles.length || tiles.length < min) return;
    const placed = await placeTiles(tiles);
    log(`layout: ${placed}/${tiles.length} tile(s) in ${Date.now() - started}ms`);
  });
}

/**
 * Wait (briefly) until the tab model shows `n` of our tiles — just-created
 * terminal editors register asynchronously, and joining before they exist would
 * let one land in a non-first group mid-layout. No-op on a blind host.
 */
async function waitForTileTabs(n, ms) {
  if (!tabModelUsable()) return;
  const ok = await waitUntil(() => ownTileTabCount() >= n, ms);
  if (!ok) log(`layout: only ${ownTileTabCount()}/${n} tile tab(s) registered after ${ms}ms`);
}

function getConfig() {
  return vscode.workspace.getConfiguration("claudeTerminals");
}

/**
 * Bundle id of the running editor app, used so a clicked notification activates
 * VS Code (or Insiders/VSCodium/Cursor) rather than whatever ran the notifier.
 * macOS sets `__CFBundleIdentifier` for Launch-Services-started apps and the
 * extension host inherits it, which covers every fork for free; we fall back to
 * mapping the app name for the common cases.
 */
function appBundleId() {
  const fromEnv = process.env.__CFBundleIdentifier;
  if (fromEnv) return fromEnv;
  switch (vscode.env.appName) {
    case "Visual Studio Code":
      return "com.microsoft.VSCode";
    case "Visual Studio Code - Insiders":
      return "com.microsoft.VSCodeInsiders";
    case "VSCodium":
      return "com.vscodium";
    default:
      return undefined;
  }
}

/**
 * Fire an OS-native notification banner that shows even when VS Code is in the
 * background — a real system notification, not an in-app toast. On macOS we
 * prefer the bundled `media/notifier/Agent Grid.app` helper (our own icon on the
 * banner, click activates the editor), then `terminal-notifier`, whose
 * notification is also a real signed app bundle, so
 * a click can ACTIVATE VS Code (`-activate <bundleId>`) — after which the
 * onDidChangeWindowState handler reveals the finished terminal. This is the only
 * way to redirect the click: `osascript`'s `display notification` is owned by
 * Script Editor, so clicking it launches Script Editor (and Finder), never VS
 * Code. We fall back to `osascript` when terminal-notifier isn't installed, and
 * to an in-window message (with a working Show button) if even that fails.
 */
function notifyOS(title, body, terminal) {
  const fallback = () =>
    vscode.window
      .showInformationMessage(`${title}: ${body}`, "Show")
      .then((pick) => {
        if (pick === "Show" && terminal && owned.has(terminal)) {
          revealAgent(terminal);
        }
      });
  try {
    if (process.platform === "darwin") {
      // AppleScript string literals: escape backslashes first, then quotes.
      const esc = (s) =>
        String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      const osascriptBanner = () => {
        const script = `display notification "${esc(body)}" with title "${esc(title)}"`;
        cp.execFile("osascript", ["-e", script], (err) => {
          if (err) fallback();
        });
      };
      // terminal-notifier (if installed) so the click activates VS Code; on
      // ENOENT or any failure, fall back to the osascript banner.
      const bundleId = appBundleId();
      const terminalNotifier = () => {
        const tnArgs = ["-title", String(title), "-message", String(body)];
        if (bundleId) tnArgs.push("-activate", bundleId, "-sender", bundleId);
        cp.execFile("terminal-notifier", tnArgs, (err) => {
          if (err) osascriptBanner();
        });
      };
      // First choice: our bundled "Agent Grid.app" helper, so the banner
      // carries our own icon and a click activates the editor. It prints
      // "posted" and then lingers (up to 10 min, one instance at most) to catch
      // the click, so success is read from stdout, not the exit code. A nonzero
      // exit (e.g. 3 = notifications denied), a spawn error, or no "posted"
      // within 8s (the first-run permission prompt still open) falls through.
      const helper =
        extContext &&
        path.join(extContext.extensionPath, "media", "notifier", "Agent Grid.app",
          "Contents", "MacOS", "agent-grid-notifier");
      if (!helper || !fs.existsSync(helper)) {
        terminalNotifier();
      } else {
        const hArgs = ["--title", "Agent Grid", "--message", String(body)];
        if (bundleId) hArgs.push("--activate", bundleId);
        let settled = false;
        const child = cp.spawn(helper, hArgs, {
          detached: true,
          stdio: ["ignore", "pipe", "ignore"],
        });
        const done = (ok) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          child.stdout.destroy();
          if (ok) child.unref();
          else {
            try { child.kill(); } catch (_) {}
            terminalNotifier();
          }
        };
        const timer = setTimeout(() => done(false), 8000);
        let out = "";
        child.stdout.on("data", (d) => {
          out += d;
          if (out.includes("posted")) done(true);
        });
        child.on("error", () => done(false));
        child.on("exit", () => done(out.includes("posted")));
      }
    } else if (process.platform === "linux") {
      cp.execFile("notify-send", [String(title), String(body)], (err) => {
        if (err) fallback();
      });
    } else if (process.platform === "win32") {
      // A dependency-free toast via PowerShell's BurntToast-less WinRT API is
      // fiddly and version-sensitive; use the in-window message on Windows.
      fallback();
    } else {
      fallback();
    }
  } catch (_) {
    fallback();
  }
}

/**
 * Called for every chunk of output from any terminal. When one of OUR agent
 * terminals emits a bell (\x07) it's announced as finished (sound + banner, see
 * announceAgentEvent). This is the fallback signal: terminals launched with
 * hooks defer to their hook events and only use the bell if none arrives.
 */
function handleTerminalData(terminal, data) {
  // A terminal we didn't launch joins `owned` once its title shows Claude Code
  // (see detectFromTitle); until then the task line, bell and banners skip it.
  if (!owned.has(terminal) && !detectFromTitle(terminal, data)) return;
  trackTerminalTitle(terminal, data); // Running view task line; before the bell's early returns
  if (!data || data.indexOf("\u0007") === -1) return; // fast path: no BEL at all
  // A BEL byte isn't only the audible bell -- it is also the string terminator
  // for OSC escape sequences (ESC ] ... BEL), which is how programs set the
  // terminal title/tab name. Claude Code rewrites its title constantly (status,
  // spinner), so a naive indexOf fires on every repaint. Strip OSC strings first
  // (BEL- or ST-terminated); only a bare BEL that survives is a genuine bell.
  const stripped = data.replace(/\u001b\][\s\S]*?(?:\u0007|\u001b\\)/g, "");
  if (stripped.indexOf("\u0007") === -1) return; // only OSC terminators, no bell

  // Reader tiles refine their status from the bell before any notification
  // gating below: the pill should flip to Done / Needs you even when banners are
  // off, focused-only, or inside the cooldown window.
  const tile = tileForTerminal(terminal);
  if (tile) {
    try {
      tile.onBell();
    } catch (err) {
      console.error("Agent Grid: reader bell status failed", err);
    }
  }

  // A terminal we launched with hooks (see withAgentHooks) reports done /
  // needs-input precisely; its bell is only a fallback. The hook's event file
  // lands a beat after the bell, so wait briefly and drop the bell if a hook
  // event covered it — otherwise you'd hear every turn twice.
  const event = tile && tile.status === "needs-input" ? "needs-input" : "done";
  if (hookedTerminals.has(terminal)) {
    setTimeout(() => {
      const last = lastHookEventAt.get(terminal) || 0;
      if (Date.now() - last < BELL_HOOK_GRACE_MS * 2) return;
      log(`[${terminal.name}] bell with no hook event, announcing from bell`);
      announceAgentEvent(terminal, event, null);
    }, BELL_HOOK_GRACE_MS);
    return;
  }
  announceAgentEvent(terminal, event, null);
}

// --- Agent events: launch-time hooks, sounds, banners ----------------------
// The bell is unreliable (Claude's default notification channel doesn't ring
// it in VS Code/Cursor terminals, and it can't say "done" vs "needs you"). So
// agents WE launch get hooks scoped to that one process: Claude via
// `--settings <file>` (merged on top of the user's own settings, which stay
// untouched), Codex via a `-c notify=[...]` override that chains to the user's
// own notify program. Each hook drops one small file into EVENTS_DIR named
// `<agentId>.<kind>.<sec>.<pid>.json`; the agent id comes from an env var we
// set on that terminal, so the file maps back to exactly one terminal.

const AGENT_ID_ENV = "CODEX_GRID_AGENT_ID";
/** The name we gave the terminal, so a restore that renamed it "zsh" can recover it. */
const AGENT_NAME_ENV = "CODEX_GRID_AGENT_NAME";
const EVENTS_DIR_ENV = "CODEX_GRID_EVENTS_DIR";
const EVENTS_DIR = path.join(os.tmpdir(), `claude-terminals-${APP_KEY}-events`);
const CLAUDE_HOOKS_FILE = path.join(
  os.tmpdir(),
  `claude-terminals-${APP_KEY}-hooks.json`
);
/** How long a bell waits for a hook event before announcing on its own. */
const BELL_HOOK_GRACE_MS = 1500;
/** Event files older than this are stale (from before a reload) or orphaned. */
const EVENT_FILE_TTL_MS = 2 * 60 * 1000;
const EVENT_FILE_RE = /^([0-9a-f-]{36})\.(prompt|stop|stopfail|notify|codex)\.\d+\.\d+\.json$/;
/** agent id → terminal, filled at creation; restored terminals resolve via creationOptions. */
const agentTerminals = new Map();
/** Terminals launched with hooks, whose bells defer to the hook events. */
const hookedTerminals = new WeakSet();
/** terminal → time of its last hook event, for deduping the bell fallback. */
const lastHookEventAt = new WeakMap();

/**
 * The shell snippet each Claude hook runs: copy the hook's stdin JSON into a
 * uniquely named event file (written to .tmp then renamed, so the watcher never
 * reads half a file). It does nothing outside our terminals (no agent id) and
 * always exits 0 — a failing Stop hook must never block or alter the agent.
 */
function claudeHookCommand(kind) {
  // The prompt hook only marks the time; keep the prompt's text off disk.
  const save = kind === "prompt" ? `cat > /dev/null && : > "$f.tmp"` : `cat > "$f.tmp"`;
  return (
    `[ -n "$${AGENT_ID_ENV}" ] && [ -d "$${EVENTS_DIR_ENV}" ] && ` +
    `f="$${EVENTS_DIR_ENV}/$${AGENT_ID_ENV}.${kind}.$(date +%s).$$" && ` +
    `${save} && mv "$f.tmp" "$f.json"; exit 0`
  );
}

/**
 * Write the events dir and the Claude settings file passed via --settings.
 * `UserPromptSubmit` starts the turn clock (see turnTimer).
 * `Notification` covers permission prompts and other "waiting on you" dialogs;
 * PermissionRequest is deliberately NOT used — it also fires for requests the
 * user's own hooks auto-approve, which would ping for nothing.
 */
function ensureHookFiles() {
  try {
    fs.mkdirSync(EVENTS_DIR, { recursive: true });
    const hook = (kind) => [
      { hooks: [{ type: "command", command: claudeHookCommand(kind) }] },
    ];
    const json = JSON.stringify(
      {
        hooks: {
          UserPromptSubmit: hook("prompt"),
          Stop: hook("stop"),
          StopFailure: hook("stopfail"),
          Notification: hook("notify"),
        },
      },
      null,
      2
    );
    let current = null;
    try {
      current = fs.readFileSync(CLAUDE_HOOKS_FILE, "utf8");
    } catch (_) {}
    if (current !== json) fs.writeFileSync(CLAUDE_HOOKS_FILE, json);
    return true;
  } catch (err) {
    console.error("Agent Grid: writing agent hook files failed", err);
    return false;
  }
}

/** Whether a command launches the `codex` CLI (bare or by path). */
function isCodexCommand(command) {
  return /^\s*(\S*\/)?codex(\s|;|$)/.test(String(command || ""));
}

/**
 * The `-c 'notify=[...]'` argument for a Codex launch, or null to skip hooks.
 * Codex's `notify` is a single program (invoked with a JSON payload as its last
 * argument on agent-turn-complete), so overriding it would silently drop the
 * user's own notify — instead our wrapper records the event and then execs the
 * user's program with the same payload. If the user's notify can't be read
 * reliably (multi-line array, odd quoting) we skip Codex hooks rather than risk
 * breaking it; the bell fallback still applies. Codex's own `hooks` config was
 * tried via -c and did not fire, so notify it is.
 */
function codexNotifyArg() {
  const configPath = path.join(
    process.env.CODEX_HOME || path.join(os.homedir(), ".codex"),
    "config.toml"
  );
  let userNotify = [];
  try {
    const text = fs.readFileSync(configPath, "utf8");
    const top = text.split(/^\s*\[/m)[0]; // top-level keys only, before any table
    if (/^\s*notify\s*=/m.test(top)) {
      const m = top.match(/^\s*notify\s*=\s*(\[[^\n]*\])\s*(?:#.*)?$/m);
      if (!m) return null;
      userNotify = JSON.parse(m[1]);
      if (!Array.isArray(userNotify) || !userNotify.every((s) => typeof s === "string")) {
        return null;
      }
    }
  } catch (err) {
    if (err && err.code !== "ENOENT") return null;
  }
  const script =
    `for p; do :; done; [ -n "$${AGENT_ID_ENV}" ] && [ -d "$${EVENTS_DIR_ENV}" ] && ` +
    `f="$${EVENTS_DIR_ENV}/$${AGENT_ID_ENV}.codex.$(date +%s).$$" && ` +
    `printf %s "$p" > "$f.tmp" && mv "$f.tmp" "$f.json"; ` +
    `[ $# -gt 1 ] && exec "$@"; exit 0`;
  const argv = ["sh", "-c", script, "sh", ...userNotify];
  // JSON strings are valid TOML basic strings; the whole array goes inside one
  // single-quoted shell word, so a single quote anywhere means we can't.
  const toml = `[${argv.map((s) => JSON.stringify(s)).join(",")}]`;
  if (toml.includes("'")) return null;
  return `-c 'notify=${toml}'`;
}

/**
 * Append our hook flags to an agent launch command, or return null to leave it
 * alone: only a bare `claude …` / `codex …` command (no shell operators, so the
 * flags can't land on some other program), and never on Windows, where the
 * hooks' POSIX shell snippets wouldn't run.
 */
function withAgentHooks(command) {
  const cmd = String(command || "").trim();
  if (!cmd || process.platform === "win32") return null;
  if (/[;&|<>`]|\$\(/.test(cmd)) return null;
  if (EVENTS_DIR.includes("'") || CLAUDE_HOOKS_FILE.includes("'")) return null;
  if (isClaudeCommand(cmd)) {
    return ensureHookFiles() ? `${cmd} --settings '${CLAUDE_HOOKS_FILE}'` : null;
  }
  if (isCodexCommand(cmd)) {
    const arg = codexNotifyArg();
    if (!arg || !ensureHookFiles()) return null;
    return `${cmd} ${arg}`;
  }
  return null;
}

/**
 * Prepare one agent terminal's command and env: hook flags plus a fresh agent
 * id, the events dir and the terminal `name` in its env (merged over `baseEnv`,
 * e.g. CLAUDE_ENV_UNSET). Commands we don't recognize come back unchanged. Call
 * registerAgent with the created terminal and the returned agentId.
 */
function agentLaunch(command, baseEnv, name) {
  const hooked = withAgentHooks(command);
  if (!hooked) return { command, env: baseEnv, agentId: null };
  const agentId = crypto.randomUUID();
  const env = Object.assign({}, baseEnv || {}, {
    [AGENT_ID_ENV]: agentId,
    [EVENTS_DIR_ENV]: EVENTS_DIR,
  });
  if (name) env[AGENT_NAME_ENV] = name;
  return { command: hooked, env, agentId };
}

function registerAgent(terminal, agentId) {
  if (!terminal || !agentId) return;
  agentTerminals.set(agentId, terminal);
  hookedTerminals.add(terminal);
}

/**
 * The terminal for an agent id. After a window reload our map is empty but the
 * agent keeps running with its env, so fall back to the env VS Code reports in
 * each owned terminal's creationOptions (best effort: not every host keeps it).
 */
function terminalForAgent(agentId) {
  const known = agentTerminals.get(agentId);
  if (known && owned.has(known)) return known;
  for (const t of owned) {
    if (envAgentId(t) === agentId) {
      registerAgent(t, agentId);
      return t;
    }
  }
  return null;
}

/** A terminal's creation env (VS Code keeps it across restores; best effort). */
function creationEnv(terminal) {
  try {
    const env = terminal && terminal.creationOptions && terminal.creationOptions.env;
    return env && typeof env === "object" ? env : null;
  } catch (_) {
    return null;
  }
}

/** The agent id we put in a terminal's env at launch, or null. */
function envAgentId(terminal) {
  const env = creationEnv(terminal);
  const id = env && env[AGENT_ID_ENV];
  return typeof id === "string" && id ? id : null;
}

/**
 * The name to show for an agent terminal: its own, unless a restore renamed it
 * to the bare shell ("zsh") — then the name we stored in its env at launch.
 */
function agentDisplayName(terminal) {
  const name = terminal.name;
  if (!genericAgentTabName(name)) return name;
  const env = creationEnv(terminal);
  const stored = env && env[AGENT_NAME_ENV];
  if (typeof stored === "string" && stored) return stored;
  // A detected agent (see detectAgent) gets a numbered label so several
  // "zsh" / "claude" rows stay distinguishable.
  return detectedLabels.get(terminal) || name;
}

/** Tab names that don't identify one agent: a shell, the bare CLI, a Claude title. */
function genericAgentTabName(name) {
  return (
    terminalTitle.isShellTitle(name) ||
    /^(?:claude|claude code|codex|node)$/i.test(String(name || "").trim()) ||
    terminalTitle.isClaudeTitle(name)
  );
}

/**
 * Turn one hook payload into done / needs-input (or null to ignore). Claude's
 * idle reminder ("waiting for your input", ~60s after a turn) and auth notices
 * are skipped: the turn's Stop already announced it.
 */
function classifyHookEvent(kind, payload) {
  if (kind === "stop" || kind === "codex") return { event: "done", message: null };
  if (kind === "stopfail") return { event: "done", message: "stopped on an error" };
  if (kind === "notify") {
    const type = payload && payload.notification_type;
    const message = payload && typeof payload.message === "string" ? payload.message : null;
    if (type === "idle_prompt" || type === "auth_success") return null;
    if (!type && message && /waiting for your input/i.test(message)) return null;
    return { event: "needs-input", message };
  }
  return null;
}

let drainingEvents = false;
/**
 * Consume event files addressed to our terminals. Other windows of the same app
 * share EVENTS_DIR, so files for agents we don't own are left for their window
 * and only reaped once stale.
 */
function drainAgentEvents() {
  if (drainingEvents) return;
  drainingEvents = true;
  try {
    let names = [];
    try {
      names = fs.readdirSync(EVENTS_DIR);
    } catch (_) {
      return;
    }
    const now = Date.now();
    for (const name of names) {
      const file = path.join(EVENTS_DIR, name);
      const m = EVENT_FILE_RE.exec(name);
      let age = 0;
      try {
        age = now - fs.statSync(file).mtimeMs;
      } catch (_) {
        continue;
      }
      if (!m) {
        if (age > EVENT_FILE_TTL_MS) fs.rmSync(file, { force: true });
        continue;
      }
      const terminal = terminalForAgent(m[1]);
      if (!terminal) {
        if (age > EVENT_FILE_TTL_MS) fs.rmSync(file, { force: true });
        continue;
      }
      let payload = null;
      try {
        payload = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch (_) {}
      fs.rmSync(file, { force: true });
      if (age > EVENT_FILE_TTL_MS) continue; // stale: from before a reload
      if (m[2] === "prompt") {
        clearHeldAlert(terminal);
        turnTimer.prompt(terminal, now - age);
        continue;
      }
      if (m[2] === "codex") {
        const startedAt = uuidV7Time(payload && payload["turn-id"]);
        if (startedAt) turnTimer.prompt(terminal, startedAt);
      }
      const result = classifyHookEvent(m[2], payload);
      log(`[${terminal.name}] hook ${m[2]} → ${result ? result.event : "ignored"}`);
      if (result) onAgentEvent(terminal, result.event, result.message);
    }
  } catch (err) {
    console.error("Agent Grid: reading agent events failed", err);
  } finally {
    drainingEvents = false;
  }
}

/**
 * Watch EVENTS_DIR: fs.watch for promptness, plus a slow poll because fs.watch
 * can miss events (or be unavailable) on some filesystems.
 */
function startAgentEventWatcher(context) {
  ensureHookFiles();
  let watcher = null;
  try {
    watcher = fs.watch(EVENTS_DIR, () => drainAgentEvents());
    watcher.on("error", () => {});
  } catch (err) {
    log(`fs.watch on events dir failed, polling only: ${err && err.message}`);
  }
  const poll = setInterval(drainAgentEvents, 2000);
  context.subscriptions.push({
    dispose() {
      clearInterval(poll);
      if (watcher) watcher.close();
    },
  });
  drainAgentEvents();
}

/** A precise event from an agent's hook. */
function onAgentEvent(terminal, event, message) {
  if (!owned.has(terminal)) return;
  lastHookEventAt.set(terminal, Date.now());
  const tile = tileForTerminal(terminal);
  if (tile) {
    try {
      tile.bellOverride = true;
      tile.setStatus(event === "needs-input" ? "needs-input" : "done");
    } catch (err) {
      console.error("Agent Grid: reader status from hook failed", err);
    }
  }
  announceAgentEvent(terminal, event, message);
}

/**
 * Whether you're already looking at this agent: the window is focused and its
 * tile, or its terminal editor, is the active tab. Then a sound would only nag.
 */
function agentInView(terminal) {
  if (!vscode.window.state.focused) return false;
  const tile = tileForTerminal(terminal);
  if (tile) return activeTile() === tile;
  const group = vscode.window.tabGroups.activeTabGroup;
  const tab = group && group.activeTab;
  return (
    vscode.window.activeTerminal === terminal &&
    !!tab &&
    isTerminalTab(tab) &&
    tab.label === terminal.name
  );
}

function clearHeldAlert(terminal) {
  clearTimeout(heldAlerts.get(terminal));
  heldAlerts.delete(terminal);
}

/**
 * Whether the turn is still too short to alert about (notifyMinSeconds). A
 * quick "done" is dropped. A quick "needs input" is held instead, and announced
 * once the turn is long enough if the agent is still waiting — otherwise a
 * prompt in the first minute would leave it stuck with no alert at all.
 */
function tooQuickToAlert(terminal, event, message) {
  clearHeldAlert(terminal);
  const minSeconds = Number(getConfig().get("notifyMinSeconds", 60));
  const wait = msUntilAlert(turnTimer.startedAt(terminal), Date.now(), minSeconds * 1000);
  if (event === "done") turnTimer.end(terminal);
  if (wait <= 0) return false;
  log(`[${terminal.name}] ${event} ${Math.ceil(wait / 1000)}s short of the alert minimum`);
  if (event === "needs-input") {
    heldAlerts.set(
      terminal,
      setTimeout(() => {
        heldAlerts.delete(terminal);
        if (agentStatuses.get(terminal) !== "needs-input") return; // answered meanwhile
        announceAgentEvent(terminal, event, message);
      }, wait)
    );
  }
  return true;
}

/**
 * Sound + banner for one agent event, unless its turn was quick (see
 * tooQuickToAlert), with a per-terminal, per-event cooldown
 * (so "needs input" right after "done" still gets through). The sound plays
 * even when the window is focused — you may be in another tile or file — unless
 * this agent is the one in front of you. Banners keep their own settings.
 */
function announceAgentEvent(terminal, event, message) {
  if (!owned.has(terminal)) return;
  setRunningStatus(terminal, event === "needs-input" ? "needs-input" : "done"); // Running view, before any gating
  if (tooQuickToAlert(terminal, event, message)) return;
  const cfg = getConfig();
  const now = Date.now();
  const cooldown = Math.max(0, Number(cfg.get("notifyCooldownMs")) || 0);
  let seen = lastNotified.get(terminal);
  if (!seen || typeof seen !== "object") {
    seen = {};
    lastNotified.set(terminal, seen);
  }
  if (now - (seen[event] || 0) < cooldown) return;
  seen[event] = now;

  if (!agentInView(terminal)) playAgentSound(event);

  if (!cfg.get("notifyOnFinish", true)) return;
  if (cfg.get("notifyOnlyWhenUnfocused", false) && vscode.window.state.focused) {
    return;
  }
  const folder =
    vscode.workspace.workspaceFolders &&
    vscode.workspace.workspaceFolders[0] &&
    vscode.workspace.workspaceFolders[0].name;
  let body;
  if (event === "needs-input") {
    const detail = message ? String(message).replace(/\s+/g, " ").trim().slice(0, 140) : "";
    body = `${terminal.name} needs your input`;
    if (detail) body += ` — ${detail}`;
    else if (folder) body += ` — ${folder}`;
  } else {
    body = `${terminal.name} finished`;
    if (message) body += ` (${message})`;
    if (folder) body += ` — ${folder}`;
  }
  // Remember which terminal to jump to when this window next gains focus (the
  // user clicking the notification brings VS Code forward). Only this window has
  // the terminal in `owned`, so only it will reveal — the right window wins.
  pendingReveal = { terminal, at: now };
  notifyOS("Agent Grid", body, terminal);
}

/** macOS system sounds offered as alternatives to the bundled ones. */
const SYSTEM_SOUND_DIR = "/System/Library/Sounds";

/**
 * Which file to play: the bundled media/sounds WAV ("default", generated by
 * scripts/generate-sounds.js) or, on macOS, a named system sound.
 */
function soundFileFor(event) {
  const needs = event === "needs-input";
  const choice = String(
    getConfig().get(needs ? "soundNeedsInput" : "soundDone", "default") || "default"
  );
  if (process.platform === "darwin" && choice !== "default" && /^[A-Za-z]+$/.test(choice)) {
    const file = path.join(SYSTEM_SOUND_DIR, `${choice}.aiff`);
    if (fs.existsSync(file)) return file;
  }
  if (!extContext) return null;
  return path.join(
    extContext.extensionPath,
    "media",
    "sounds",
    needs ? "needs-input.wav" : "done.wav"
  );
}

/** Play the event's sound, best effort: afplay / paplay→aplay / PowerShell SoundPlayer. */
function playAgentSound(event) {
  if (getConfig().get("sound", "on") === "off") return;
  const file = soundFileFor(event);
  if (!file) return;
  const done = (err) => {
    if (err) log(`sound failed: ${err.message}`);
  };
  try {
    if (process.platform === "darwin") {
      cp.execFile("afplay", [file], done);
    } else if (process.platform === "linux") {
      cp.execFile("paplay", [file], (err) => {
        if (err) cp.execFile("aplay", ["-q", file], done);
      });
    } else if (process.platform === "win32") {
      const ps = `(New-Object Media.SoundPlayer '${file.replace(/'/g, "''")}').PlaySync()`;
      cp.execFile(
        "powershell",
        ["-NoProfile", "-NonInteractive", "-Command", ps],
        { windowsHide: true },
        done
      );
    }
  } catch (err) {
    console.error("Agent Grid: playing sound failed", err);
  }
}

/**
 * Normalize a preset into a flat list of terminal specs:
 *   { name, cwd, command }
 */
function selectedAgent() {
  return getConfig().get("agent", "codex") === "claude" ? "claude" : "codex";
}

function selectedAgentLabel() {
  return selectedAgent() === "claude" ? "Claude" : "Codex";
}

function selectedAgentCommand() {
  const agent = selectedAgent();
  return getConfig().get(`${agent}Command`) || agent;
}

/**
 * Always "terminal": reader mode is hidden and disabled (it didn't work reliably),
 * so any leftover `claudeTerminals.view` value in user settings is ignored.
 */
function selectedView() {
  return "terminal";
}

/**
 * Whether new agents open as reader tiles. Only Claude has a transcript format
 * we parse, so Codex always stays a plain terminal whatever the switch says.
 * Also requires the reader modules + webview assets to actually be present, so a
 * half-installed build degrades to terminals instead of opening blank tiles.
 */
function readerModeActive() {
  // Reader mode is disabled for now (it didn't work properly); the ReaderTile code
  // stays dormant so it can come back. Was:
  //   selectedAgent() === "claude" && selectedView() === "reader" && readerAvailable()
  return false;
}

/**
 * Specs for a preset. Names are left undefined unless the preset gives one:
 * openPreset numbers the rest after the agents already open, so a second preset
 * opened "brand-new" doesn't produce a second "Claude 1..N" (duplicate names
 * were persisted and then confused re-linking after a reload).
 */
function expandPreset(preset) {
  const defaultCommand = selectedAgentCommand();

  if (Array.isArray(preset.terminals) && preset.terminals.length > 0) {
    return preset.terminals.map((t) => ({
      name: t.name || undefined,
      cwd: t.cwd || undefined,
      command: t.command || defaultCommand,
    }));
  }

  const count = Math.max(1, Number(preset.count) || 1);
  const command = preset.command || defaultCommand;
  const specs = [];
  for (let i = 0; i < count; i++) {
    specs.push({ name: undefined, cwd: undefined, command });
  }
  return specs;
}

/**
 * Build a VS Code editor layout tree that tiles `n` groups into a balanced
 * grid. We pick the fewest rows that keep each row within `maxColumns`, then
 * spread the terminals across those rows as evenly as possible (e.g. 10 with a
 * cap of 5 → 5/5; with a cap of 3 → 3/3/2/2). The `maxColumns` cap keeps cells
 * from getting too narrow to render Claude's UI on small displays.
 * orientation 1 = stack rows vertically; inner groups split horizontally.
 */
function buildGridLayout(n) {
  const maxCols = Math.max(1, Number(getConfig().get("maxColumns")) || 3);
  const numRows = Math.max(1, Math.ceil(n / maxCols));
  const base = Math.floor(n / numRows);
  let extra = n % numRows; // first `extra` rows get one more terminal

  const rows = [];
  for (let r = 0; r < numRows; r++) {
    const inRow = base + (extra > 0 ? 1 : 0);
    if (extra > 0) extra--;
    const rowGroups = [];
    // Equal `size` within the row → even tile widths; equal `size` per row →
    // even row heights. Making the split explicit keeps VS Code from handing a
    // reshaped grid uneven fractions (the "super weird" 5-terminal proportions).
    for (let c = 0; c < inRow; c++) rowGroups.push({ size: 1 });
    rows.push({ size: 1, groups: rowGroups });
  }
  return { orientation: 1, groups: rows };
}

async function openPreset(preset) {
  const specs = expandPreset(preset);
  const total = specs.length;

  // If we already have Claude terminals open, ask whether to fold them into
  // this preset (reuse the open ones, only spin up the difference) or ignore
  // them and open a fresh set. Reused terminals go first in the grid.
  const existing = Array.from(owned);
  let reuseCount = 0;
  if (existing.length > 0) {
    const reuseN = Math.min(existing.length, total);
    const newN = total - reuseN;
    const plural = existing.length === 1 ? "" : "s";
    const reuseItem = {
      label:
        newN > 0
          ? `$(add) Keep ${reuseN} open, open ${newN} new`
          : `$(layout) Reuse ${reuseN} existing, re-tile`,
      description: `${total} total`,
      mode: "reuse",
    };
    const newItem = {
      label: `$(terminal) Open ${total} brand-new terminals`,
      description: `keeps the ${existing.length} already open, separate`,
      mode: "new",
    };
    const choice = await vscode.window.showQuickPick([reuseItem, newItem], {
      placeHolder: `${existing.length} agent terminal${plural} already open — reuse or open new?`,
    });
    if (!choice) return; // cancelled
    if (choice.mode === "reuse") reuseCount = reuseN;
  }

  const workspaceFolder =
    vscode.workspace.workspaceFolders &&
    vscode.workspace.workspaceFolders[0] &&
    vscode.workspace.workspaceFolders[0].uri.fsPath;

  // Resolve every spec's working directory up front so overflow specs sent to
  // a second window (which may have no workspace folder) still land correctly.
  // Unnamed specs that will actually be created (everything past the reused
  // ones) are numbered after the highest agent number already in use. Done here
  // rather than in spawnTerminals so overflow specs carry their names into the
  // second window, which owns nothing and would otherwise restart at 1.
  const agentLabel = selectedAgentLabel();
  let nextNum = highestAgentNumber();
  const resolved = specs.map((s, i) => ({
    name: s.name || (i < reuseCount ? undefined : `${agentLabel} ${++nextNum}`),
    cwd: s.cwd || workspaceFolder || undefined,
    command: s.command,
  }));

  const reused = existing.slice(0, reuseCount);

  // Decide how many terminals this window keeps. Anything past the spillover
  // threshold is handed to a second window so a small screen isn't crammed.
  const threshold = Math.max(0, Number(getConfig().get("spilloverThreshold")) || 0);
  let keepCount = total;
  if (threshold > 0 && total > threshold) {
    keepCount = Math.max(reuseCount, threshold);
  }

  const currentSpecs = resolved.slice(reuseCount, keepCount);
  const overflowSpecs = resolved.slice(keepCount);

  await spawnTerminals(currentSpecs, reused);

  // Hand the remainder to a fresh window. The specs carry absolute, pre-resolved
  // cwds, and the workspace folder rides along in the spill file so the new
  // window can land on the same project (see openOverflowWindow / consumeSpill).
  if (overflowSpecs.length > 0) {
    writeSpill(overflowSpecs, workspaceFolder);
    // Announce in the current window before focus shifts to the new one.
    vscode.window.showInformationMessage(
      `Opened ${keepCount} here; ${overflowSpecs.length} more opening in a new window.`
    );
    await openOverflowWindow(workspaceFolder);
  }
}

/**
 * Opt-in timing diagnostics (`claudeTerminals.diagnostics`), written to the
 * "Agent Grid" output channel created in activate. Exists because launch delays
 * ("terminal opens, `claude` typed ~10s later") are invisible otherwise: this
 * timestamps creation, shell-integration readiness and command dispatch.
 */
let outputChannel = null;
function log(...parts) {
  if (!outputChannel) return;
  try {
    if (!getConfig().get("diagnostics", false)) return;
    const ts = new Date().toISOString().slice(11, 23); // HH:MM:SS.mmm
    outputChannel.appendLine(`${ts} ${parts.join(" ")}`);
  } catch (_) {}
}

/** How long a fresh terminal may take to report shell integration. */
const SHELL_INTEGRATION_WAIT_MS = 2000;
const shellIntegrationWaits = new WeakMap();

/**
 * Resolve with the terminal's shellIntegration once the host reports it, or
 * null after SHELL_INTEGRATION_WAIT_MS (shell integration off, unsupported
 * shell, or a host older than 1.93 with no such API). Memoized per terminal so
 * the wait can start the moment a terminal is created and be reused later.
 */
function waitForShellIntegration(terminal) {
  const pending = shellIntegrationWaits.get(terminal);
  if (pending) return pending;
  const started = Date.now();
  const promise = new Promise((resolve) => {
    if (terminal.shellIntegration) return resolve(terminal.shellIntegration);
    if (typeof vscode.window.onDidChangeTerminalShellIntegration !== "function") {
      return resolve(null);
    }
    let sub = null;
    const finish = (value) => {
      clearTimeout(timer);
      if (sub) sub.dispose();
      resolve(value);
    };
    const timer = setTimeout(() => {
      log(`[${terminal.name}] shell integration timeout ${Date.now() - started}ms`);
      finish(terminal.shellIntegration || null);
    }, SHELL_INTEGRATION_WAIT_MS);
    sub = vscode.window.onDidChangeTerminalShellIntegration((e) => {
      if (e.terminal !== terminal) return;
      log(`[${terminal.name}] shell integration ready +${Date.now() - started}ms`);
      finish(e.shellIntegration);
    });
  });
  shellIntegrationWaits.set(terminal, promise);
  return promise;
}

/**
 * Type `command` into `terminal` exactly once. Prefers shell integration's
 * executeCommand (it runs once the prompt is actually ready, so nothing is lost
 * to a shell still sourcing its rc files); falls back to sendText after the
 * short wait. Never sends a second time — a throw from executeCommand is logged,
 * not retried, since we can't tell whether the text already reached the shell.
 */
async function dispatchAgentCommand(terminal, command) {
  if (!terminal || !command) return;
  const integration = await waitForShellIntegration(terminal);
  if (terminal.exitStatus !== undefined) {
    log(`[${terminal.name}] closed before dispatch, skipped`);
    return;
  }
  try {
    if (integration && typeof integration.executeCommand === "function") {
      integration.executeCommand(command);
      log(`[${terminal.name}] dispatched via executeCommand`);
    } else {
      terminal.sendText(command, true);
      log(`[${terminal.name}] dispatched via sendText`);
    }
  } catch (err) {
    console.error("Agent Grid: dispatching agent command failed", err);
  }
}

/** Whether a command launches the `claude` CLI (bare or by path). */
function isClaudeCommand(command) {
  return /^\s*(\S*\/)?claude(\s|;|$)/.test(String(command || ""));
}

/**
 * Send each created terminal its command as soon as it exists, in grid order,
 * independently of (and concurrently with) layout. Layout used to run first —
 * seconds of group shuffling on a 6-tile grid — and could throw and skip
 * dispatch entirely, so `claude` showed up typed ~10s after its terminal.
 *
 * Launching several `claude` processes at the exact same instant makes them
 * race on refreshing the OAuth token in the keychain; the losers get bounced
 * to a login prompt. So each `claude` launch after the first waits
 * `launchStaggerMs` behind the previous one. The first goes out immediately and
 * other agents aren't staggered.
 */
function createCommandDispatcher() {
  const stagger = Math.max(0, Number(getConfig().get("launchStaggerMs")) || 0);
  let lastClaudeAt = 0;
  let chain = Promise.resolve();
  return {
    add(terminal, command) {
      if (!terminal || !command) return;
      // Start the readiness wait now so it overlaps the remaining creations.
      waitForShellIntegration(terminal);
      chain = chain
        .then(async () => {
          await waitForShellIntegration(terminal);
          if (isClaudeCommand(command)) {
            const wait = lastClaudeAt ? lastClaudeAt + stagger - Date.now() : 0;
            if (wait > 0) await sleep(wait);
            lastClaudeAt = Date.now();
          }
          await dispatchAgentCommand(terminal, command);
        })
        .catch((err) => console.error("Agent Grid: command dispatch failed", err));
    },
    /** Resolves once every queued command has been sent (never rejects). */
    done() {
      return chain;
    },
  };
}

/**
 * Create each spec as a terminal (or reader tile) in the active editor group,
 * tile the whole set (any `reused` terminals first, then the new ones) into a
 * balanced grid with one layoutAgents pass, and send each new terminal its
 * command — staggered to avoid the auth race.
 *
 * Creating everything in one group and laying out once replaces the old
 * newGroupRight-per-terminal + settle sleeps; `Beside` is still avoided, it
 * intermittently tabs terminals together.
 */
async function spawnTerminals(specs, reused) {
  rememberLastAgent(selectedAgent());
  reused = reused || [];
  const created = [];

  // Decided once per spawn, in the window doing the spawning — so spillover and
  // inbox specs (which carry only name/cwd/command) follow the same global
  // setting as presets and Add terminal.
  //
  // Reader mode: the terminal goes to the bottom PANEL (it still runs the real
  // `claude` TUI, and survives reloads like any panel terminal) and the editor
  // group gets a ReaderTile webview instead. layoutAgents grids the tile panels
  // exactly as it does terminal editors (see gridTiles).
  const reader = readerModeActive();

  // Commands go out as each terminal is created, not after layout.
  const dispatcher = createCommandDispatcher();
  const spawnStart = Date.now();

  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i];
    // Every tile is created in the active group; layoutAgents then spreads them
    // out in one pass, so there is no per-terminal split + settle delay.
    const name = spec.name || nextAgentName();
    if (reader) {
      // An explicit cwd (rather than letting VS Code default it) so the tile
      // follows the same `projects/<encoded cwd>` folder Claude writes to, even
      // when `terminal.integrated.cwd` would have sent the shell elsewhere.
      const cwd = spec.cwd || currentFolder() || os.homedir();
      const launch = readerLaunch(spec.command);
      // Hook flags + agent id env for sound/banner events (see agentLaunch).
      const hooks = agentLaunch(launch.command, CLAUDE_ENV_UNSET, name);
      launch.command = hooks.command;
      const terminal = vscode.window.createTerminal({
        name,
        cwd,
        env: hooks.env,
        location: vscode.TerminalLocation
          ? vscode.TerminalLocation.Panel
          : undefined,
      });
      owned.add(terminal);
      registerAgent(terminal, hooks.agentId);
      try {
        ReaderTile.create(terminal, { name, cwd, sessionId: launch.sessionId });
      } catch (err) {
        // No tile means the agent would be invisible; surface its terminal so
        // the session is still usable.
        console.error("Agent Grid: creating reader tile failed", err);
        try {
          terminal.show(false);
        } catch (_) {}
      }
      // `; exit` closes the shell when claude exits, so the tile can't keep
      // typing into a bare shell prompt; onDidCloseTerminal then marks it ended.
      created.push({
        terminal,
        command: launch.command ? `${launch.command}; exit` : launch.command,
      });
      log(`[${name}] created (reader) +${Date.now() - spawnStart}ms`);
      dispatcher.add(terminal, created[created.length - 1].command);
    } else {
      // Hook flags + agent id env for sound/banner events (see agentLaunch).
      const hooks = agentLaunch(
        spec.command,
        // Same child-session scrub as reader mode; harmless for a plain TUI.
        selectedAgent() === "claude" ? CLAUDE_ENV_UNSET : undefined,
        name
      );
      const terminal = vscode.window.createTerminal({
        name,
        cwd: spec.cwd || undefined,
        env: hooks.env,
        location: { viewColumn: vscode.ViewColumn.Active },
      });
      terminal.show(false);
      owned.add(terminal);
      registerAgent(terminal, hooks.agentId);
      created.push({ terminal, command: hooks.command });
      log(`[${name}] created +${Date.now() - spawnStart}ms`);
      dispatcher.add(terminal, hooks.command);
    }
  }

  // Layout is best-effort and must never block or cancel the dispatch above:
  // any rejected workbench command lands in the catch below, not in our caller.
  try {
  persistOwnedNames();
  if (reader) persistReaderTiles();

  // Our tiles are in the editor area now (terminal editors and/or reader tiles),
  // so this is the moment to find out whether this host lets us see them as
  // tabs. See probeTabModel for the reader nuance.
  const editorTerminals =
    (reader ? 0 : created.length) +
    reused.filter((t) => !tileForTerminal(t)).length;
  await probeTabModel(created.length + reused.length, editorTerminals);

  // One deterministic layout pass over reused agents first, then the new ones:
  // join everything, cut the grid, move each tile into its cell. Foreign tabs
  // (files, chats) end up behind tile 1 rather than claiming cells.
  const agents = [...reused, ...created.map((c) => c.terminal)];
  await waitForTileTabs(gridTiles(agents).length, 600);
  await layoutAgents(agents);
  } catch (err) {
    console.error("Agent Grid: grid layout after spawn failed", err);
  }
  log(`layout done +${Date.now() - spawnStart}ms`);

  // Commands were queued at creation; wait for the stragglers (stagger) so
  // callers still get terminals that have been told to launch.
  await dispatcher.done();

  // Publish the new count so other windows route overflow adds correctly.
  writeHeartbeat();
  return created;
}

/**
 * Write overflow specs for a second window to pick up on startup. `folder` (an
 * fsPath, may be undefined) is the project the originating window had open; the
 * overflow window is opened onto that same folder by openOverflowWindow, and the
 * specs carry absolute cwds as a fallback for when no folder is open.
 */
function writeSpill(specs, folder, assignedWinId) {
  try {
    fs.writeFileSync(
      SPILL_FILE,
      JSON.stringify({
        at: Date.now(),
        specs,
        folder: folder || undefined,
        assignedWinId: assignedWinId || undefined,
      })
    );
  } catch (err) {
    console.error("Agent Grid: writeSpill failed", err);
  }
}

/**
 * Open the overflow window that will consume the spill file. It must land on the
 * SAME folder the originating window has open, and that is exactly the case VS
 * Code fights us on:
 *   - `openFolder(folder, { forceNewWindow })` de-duplicates against the folder
 *     that's already open and just focuses the existing window — no new window.
 *   - `newWindow()` + `openFolder(folder, { forceReuseWindow })` from the blank
 *     window hits the same de-dup: the already-open folder wins, the blank window
 *     is absorbed into the existing one and closes. This was the bug — the extra
 *     window flashed open then vanished and no terminals were ever created.
 * `duplicateWorkspaceInNewWindow` is the one command that deliberately opens the
 * current folder in a *second* window without de-duplicating, which is precisely
 * what we want. We fall back to a blank `newWindow` (the spill specs carry
 * absolute cwds, so terminals still land in the right directory) if it's missing
 * or there's no folder to duplicate.
 */
async function openOverflowWindow(folder) {
  if (folder) {
    try {
      await vscode.commands.executeCommand(
        "workbench.action.duplicateWorkspaceInNewWindow"
      );
      return;
    } catch (err) {
      console.error(
        "Agent Grid: duplicateWorkspaceInNewWindow failed, opening a blank window",
        err
      );
    }
  }
  await vscode.commands.executeCommand("workbench.action.newWindow");
}

/**
 * On startup, if a fresh spill file exists, claim it and open its terminals in
 * this window. The window is opened by openOverflowWindow, which already put us
 * on the right folder (or a blank window whose terminals use the pre-resolved
 * absolute cwds), so we simply claim the file and spawn — no folder reopen, which
 * previously absorbed and closed this window.
 */
async function consumeSpill() {
  let payload;
  try {
    if (!fs.existsSync(SPILL_FILE)) return;
    const raw = fs.readFileSync(SPILL_FILE, "utf8");
    payload = JSON.parse(raw);
  } catch (_) {
    try {
      fs.unlinkSync(SPILL_FILE);
    } catch (_) {}
    return;
  }
  if (
    !payload ||
    !Array.isArray(payload.specs) ||
    payload.specs.length === 0 ||
    Date.now() - (payload.at || 0) > SPILL_TTL_MS
  ) {
    try {
      fs.unlinkSync(SPILL_FILE);
    } catch (_) {}
    return;
  }

  try {
    fs.unlinkSync(SPILL_FILE); // claim so no other window double-opens
  } catch (_) {}

  // If the opening window addressed this one with a known id, adopt it so the
  // adds it already routed here (message files) land in THIS window.
  if (payload.assignedWinId) {
    try {
      if (WIN_ID) fs.unlinkSync(heartbeatPath(WIN_ID));
    } catch (_) {}
    WIN_ID = payload.assignedWinId;
    writeHeartbeat();
  }

  // Fresh spill window — clear any Welcome/Get Started editor first so the
  // grid isn't thrown off by an unrelated tab.
  try {
    await vscode.commands.executeCommand("workbench.action.closeAllEditors");
    await sleep(200);
  } catch (_) {}

  await spawnTerminals(payload.specs, []);
}

/**
 * Next unused "Claude N" name based on the terminals we currently own, so adding
 * one after an earlier one was closed doesn't collide (owned {1,3} → "Claude 4").
 */
function nextAgentName(label) {
  label = label || selectedAgentLabel();
  return `${label} ${highestAgentNumber(label) + 1}`;
}

/** Highest N among "<Agent> N" names of owned terminals and reader tiles. */
function highestAgentNumber(label) {
  label = label || selectedAgentLabel();
  let max = 0;
  // Reader tiles count too — including ended ones whose terminal is gone, and
  // ones still waiting to re-link after a reload — so a new agent never reuses
  // a name a visible tile already carries (names were the re-link key that let
  // two tiles claim one terminal).
  const names = Array.from(owned, (t) => t.name).concat(
    Array.from(readerTiles, (t) => t.name)
  );
  for (const n of names) {
    const m = new RegExp(`^${label} (\\d+)$`, "i").exec(n);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max;
}

/**
 * Add a single Claude terminal. While this window is below the spillover
 * threshold, the terminal opens here and the grid rebalances (e.g. 4 open → add
 * one → a 5-tile grid). Once this window is full, the add is routed to an
 * overflow window instead (see routeOverflow), so the main sidebar's + keeps
 * filling and re-tiling the extra window rather than crowding this one.
 */
async function addTerminal() {
  const folder = currentFolder();
  const command = selectedAgentCommand();
  const threshold = Math.max(
    0,
    Number(getConfig().get("spilloverThreshold")) || 0
  );

  if (threshold > 0 && owned.size >= threshold) {
    await routeOverflow(folder, threshold, command);
    return;
  }

  // Name is left to spawnTerminals so it stays sequential within this window.
  await spawnTerminals([{ cwd: folder || undefined, command }], Array.from(owned));
}

/**
 * Quick Launch (ctrl+cmd+n / ctrl+shift+alt+n): open one more terminal running
 * whichever agent the user last *launched*, as fast as possible.
 *
 * "Last launched" is kept in globalState (not the `agent` setting) so it follows
 * the user across workspaces and reflects what they actually ran, not just what
 * the sidebar switch was last flipped to. It falls back to the setting until
 * something has been launched once.
 *
 * Speed is the whole point: addTerminal → spawnTerminals runs the layout pass
 * (focus hops, grid reconcile) and only then sends the command. Here we create
 * the terminal, send the command right away, and run layoutAgents in the
 * background so the grid tidies itself without anyone waiting on it.
 */
const LAST_AGENT_KEY = "claudeTerminals.lastAgent";

/** Record which agent was just launched. Fire-and-forget; never blocks a launch. */
function rememberLastAgent(agent) {
  if (!extContext) return;
  Promise.resolve(extContext.globalState.update(LAST_AGENT_KEY, agent)).catch(
    (err) => console.error("Agent Grid: saving last agent failed", err)
  );
}

/** The agent last launched from any window, else the configured one. */
function lastLaunchedAgent() {
  const saved = extContext ? extContext.globalState.get(LAST_AGENT_KEY) : undefined;
  return saved === "claude" || saved === "codex" ? saved : selectedAgent();
}

/**
 * Where Quick Launch creates its terminal. Never Beside an empty group (that
 * left Cursor's empty-group logo on the left and "Claude 1" split off to the
 * right): an empty group is filled directly; with agent tiles already open the
 * terminal joins their area (Active) and the re-tile below grids it; only when
 * the user has nothing but their own editors open does it go Beside them.
 */
function quickLaunchColumn() {
  const groups = sortedGroups();
  const active = vscode.window.tabGroups.activeTabGroup;
  if (!groups.length || (active && active.tabs.length === 0)) return vscode.ViewColumn.Active;
  const empty = groups.find((g) => g.tabs.length === 0 && g.viewColumn);
  if (empty) return empty.viewColumn;
  if (gridTiles(Array.from(owned)).length > 0) return vscode.ViewColumn.Active;
  return vscode.ViewColumn.Beside;
}

async function quickLaunch() {
  const agent = lastLaunchedAgent();

  // Reader tiles need spawnTerminals' panel-terminal + webview setup; that path
  // already launches the configured agent, which is claude whenever
  // readerModeActive() is true.
  if (agent === "claude" && readerModeActive()) {
    await addTerminal();
    return;
  }

  const folder = currentFolder();
  const command = getConfig().get(`${agent}Command`) || agent;
  const threshold = Math.max(
    0,
    Number(getConfig().get("spilloverThreshold")) || 0
  );
  rememberLastAgent(agent);

  if (threshold > 0 && owned.size >= threshold) {
    await routeOverflow(folder, threshold, command);
    return;
  }

  try {
    // Hook flags + agent id env for sound/banner events (see agentLaunch).
    const name = nextAgentName(agent === "claude" ? "Claude" : "Codex");
    const hooks = agentLaunch(
      command,
      // Same child-session scrub as spawnTerminals (see CLAUDE_ENV_UNSET).
      agent === "claude" ? CLAUDE_ENV_UNSET : undefined,
      name
    );
    const viewColumn = quickLaunchColumn();
    log(`[${name}] quick launch into ${viewColumn === vscode.ViewColumn.Beside ? "Beside" : `column ${viewColumn}`}: ${describeGroups()}`);
    const terminal = vscode.window.createTerminal({
      name,
      cwd: folder || undefined,
      env: hooks.env,
      location: { viewColumn },
    });
    owned.add(terminal);
    registerAgent(terminal, hooks.agentId);
    terminal.show(false);
    // Exactly-once, shell-integration-aware send; not awaited so the layout
    // tidy-up below starts in parallel with the shell booting.
    dispatchAgentCommand(terminal, hooks.command).catch((err) =>
      console.error("Agent Grid: quick launch dispatch failed", err)
    );
    persistOwnedNames();
    writeHeartbeat();
    // Background re-tile (not scheduleAutoRegrid: autoRegridOnClose is about
    // closes, and a quick launch should always land in the grid). Nothing above
    // waits on it — the agent is already starting. `min: 2`: a lone agent stays
    // where quickLaunchColumn put it, so we don't fold the user's open files
    // and splits into its group.
    const agents = Array.from(owned);
    waitForTileTabs(gridTiles(agents).length, 600)
      .then(() => layoutAgents(agents, { min: 2 }))
      .catch((err) => console.error("Agent Grid: quick launch layout failed", err));
  } catch (err) {
    console.error("Agent Grid: quick launch failed", err);
    vscode.window.showErrorMessage("Agent Grid: couldn't launch a terminal.");
  }
}

/**
 * Re-tile the Claude terminals we currently have open into a fresh grid,
 * without creating new ones. Lets you fix the layout after manually moving
 * terminals around, or after opening more than one preset.
 */
async function rearrangeGrid() {
  // Count from live handles, or — after a reload, when `owned` is stale but
  // the tiles survive as tabs — from the tab model; layoutAgents picks the same.
  const handles = gridTiles(Array.from(owned)).length;
  const tabTiles = tabModelUsable() ? editorTerminalTabCount() : 0;
  if (Math.max(handles, tabTiles) < 2) {
    const totalTabs = vscode.window.tabGroups.all.reduce(
      (s, g) => s + g.tabs.length,
      0
    );
    // One stale terminal tab beside other editors: grid everything, as before.
    if (owned.size === 0 && tabTiles === 1 && totalTabs >= 2) {
      await rearrangeAllEditors();
      return;
    }
    if (owned.size === 0) {
      vscode.window.showInformationMessage(
        tabTiles
          ? "Only one terminal open — nothing to tile."
          : "No agent terminals open to rearrange. Open a preset first."
      );
    }
    return; // nothing to tile, or exactly 1 tile of ours
  }

  try {
    await layoutAgents(Array.from(owned), { min: 2 });
  } catch (err) {
    console.error("Agent Grid: rearrange failed", err);
    vscode.window.showWarningMessage(
      "Couldn't rearrange the terminal grid. Make sure the agent terminals are in the editor area."
    );
  }
}

/**
 * Whether a just-closed terminal is plausibly one of ours even when the live
 * `owned` set has gone stale — the usual case after a window reload, where the
 * terminals survive as editor tabs but we couldn't re-adopt them (the `claude`
 * TUI overwrites the "Claude N" title, so name matching misses). Matches our
 * naming pattern or a name we persisted for this workspace.
 */
function looksLikeOurs(terminal) {
  if (!terminal) return false;
  if (AGENT_NAME_RE.test(terminal.name)) return true;
  const persisted = extContext
    ? extContext.workspaceState.get(OWNED_KEY, []) || []
    : [];
  return Array.isArray(persisted) && persisted.includes(terminal.name);
}

/**
 * Count our tiles living as tabs in the editor area (across all groups):
 * terminal editors plus reader tiles. See isOurTileTab for why both count.
 */
function editorTerminalTabCount() {
  return vscode.window.tabGroups.all.reduce(
    (sum, g) =>
      sum +
      g.tabs.filter(isOurTileTab).length,
    0
  );
}

/**
 * Narrower than isOurTileTab: a tab that is one of OUR tiles specifically — a
 * reader tile, or a terminal editor whose label is a live owned terminal's
 * name, a name we persisted, or our "Claude N"/"Codex N" pattern. Any other
 * terminal editor is foreign (see layoutAgents).
 */
function isOwnTileTab(tab) {
  if (isReaderTab(tab)) return true;
  if (!isTerminalTab(tab)) return false;
  const label = tab.label;
  if (AGENT_NAME_RE.test(label)) return true;
  for (const t of owned) if (t.exitStatus === undefined && t.name === label) return true;
  const persisted = extContext ? extContext.workspaceState.get(OWNED_KEY, []) || [] : [];
  return Array.isArray(persisted) && persisted.includes(label);
}

function ownTileTabCount() {
  return vscode.window.tabGroups.all.reduce(
    (sum, g) => sum + g.tabs.filter(isOwnTileTab).length,
    0
  );
}

/**
 * Diagnostics: one line with the editor-group model as the host reports it —
 * per group (grid order) its tabs, `*` = active tab, `T` terminal, `R` reader
 * tile, `>` = active group. Lets a failed layout be read off the Output log.
 */
function describeGroups() {
  const active = vscode.window.tabGroups.activeTabGroup;
  return sortedGroups()
    .map((g) => {
      const tabs = g.tabs
        .map((t) => {
          const kind = isTerminalTab(t) ? "T" : isReaderTab(t) ? "R" : "";
          return `${t.isActive ? "*" : ""}${kind ? kind + ":" : ""}${t.label}`;
        })
        .join(", ");
      return `${g === active ? ">" : ""}${g.viewColumn}[${tabs}]`;
    })
    .join(" ");
}

function logGroups(step) {
  try {
    if (!outputChannel || !getConfig().get("diagnostics", false)) return;
    log(`layout: ${step}: ${describeGroups()}`);
  } catch (_) {}
}

/**
 * Debounced trigger for re-tiling after a terminal is closed. A single close, or
 * a burst of them, collapses into one regrid once the dust settles. No-op when
 * the user has turned the behaviour off, while closeAll is disposing our set, or
 * during host teardown.
 */
function scheduleAutoRegrid() {
  if (deactivating || closingAll) return;
  if (!getConfig().get("autoRegridOnClose", true)) return;
  if (autoRegridTimer) clearTimeout(autoRegridTimer);
  autoRegridTimer = setTimeout(() => {
    autoRegridTimer = null;
    regridAfterClose().catch((err) =>
      console.error("Agent Grid: auto-regrid failed", err)
    );
  }, 250);
}

/**
 * Re-tile the terminals still open after one (or several) were closed (also the
 * background re-tile after Quick Launch). joinAllGroups inside layoutAgents
 * swallows the phantom empty group a closed terminal leaves behind, so there is
 * no separate reaping step. With fewer than two tiles left there's nothing to
 * tile (VS Code already gives the lone terminal the whole area).
 */
async function regridAfterClose() {
  if (deactivating || closingAll) return;
  // Let VS Code finish its own reflow first — killing a terminal asynchronously
  // empties (and often auto-closes) the group it sat in.
  await sleep(80);
  try {
    await layoutAgents(Array.from(owned), { min: 2 });
  } catch (err) {
    console.error("Agent Grid: regridAfterClose layout failed", err);
  }
}

/**
 * Grid EVERYTHING in the editor area — any editor tab, whoever opened it
 * (Claude chat sessions, terminals we didn't create, regular files), one tab
 * per cell via the same join → layout → move pass (placeTabs). Handy when a
 * reload has left the extension unaware of what's open, or for arbitrary tabs.
 */
async function rearrangeAllEditors() {
  const countTabs = () =>
    vscode.window.tabGroups.all.reduce((sum, g) => sum + g.tabs.length, 0);
  if (countTabs() < 2) {
    vscode.window.showInformationMessage(
      "Need at least 2 open editor tabs to arrange into a grid."
    );
    return;
  }
  try {
    await withLayoutLock(async () => {
      const total = countTabs(); // re-read: a queued run sees the current area
      if (total >= 2) await placeTabs(total, () => true);
    });
  } catch (err) {
    console.error("Agent Grid: grid all failed", err);
    vscode.window.showWarningMessage("Couldn't grid the editor tabs.");
  }
}

async function pickAndOpenPreset() {
  const presets = listedPresets().map((e) => e.preset);
  if (presets.length === 0) {
    vscode.window.showWarningMessage(
      "No presets configured. Add some under the 'claudeTerminals.presets' setting."
    );
    return;
  }

  const items = presets.map((p) => ({
    label: p.name || "Preset",
    description: Array.isArray(p.terminals)
      ? `${p.terminals.length} terminals`
      : `${p.count || 1} terminals`,
    preset: p,
  }));

  const choice = await vscode.window.showQuickPick(items, {
    placeHolder: `Select a ${selectedAgentLabel()} terminal preset`,
  });
  if (choice) await openPreset(choice.preset);
}

async function closeAll() {
  // Suppress per-close auto-regrid while we tear the whole set down; a burst of
  // close events would otherwise each try to re-tile a shrinking grid.
  closingAll = true;
  if (autoRegridTimer) {
    clearTimeout(autoRegridTimer);
    autoRegridTimer = null;
  }
  // "Close all" has to work after a window reload too, when our live Terminal
  // handles are gone AND VS Code hasn't revived the restored terminals back into
  // `vscode.window.terminals` yet (revival is lazy — often on first focus). The
  // one surface that lists them reliably post-reload is the editor TAB model:
  // each of our terminals is an editor tab whose label VS Code persisted (e.g.
  // "Claude 1"). So we close by tab, not by terminal handle.
  const persistedNames = extContext
    ? new Set(extContext.workspaceState.get(OWNED_KEY, []) || [])
    : new Set();
  const persistedPids = extContext
    ? new Set(extContext.workspaceState.get(PIDS_KEY, []) || [])
    : new Set();
  // Reader agents too: tiles restored after a reload that haven't re-linked to
  // their panel terminal yet still know its pid (as do the persisted records),
  // so those terminals get disposed instead of lingering unseen in the panel.
  for (const tile of readerTiles) {
    if (typeof tile.pid === "number") persistedPids.add(tile.pid);
  }
  for (const r of readerRecords()) {
    if (typeof r.pid === "number") persistedPids.add(r.pid);
  }
  // Whether this workspace ever opened Claude terminals (used as a guard for the
  // rename fallback below).
  const openedHere = persistedNames.size > 0 || persistedPids.size > 0;

  // Every terminal that lives as an editor tab, and the subset that is "ours":
  // label is a persisted name or matches our "Claude N" pattern. If nothing
  // matches by label but we know we opened Claude terminals here and editor
  // terminals exist, treat them all as ours — covers a restored tab whose title
  // was renamed by the `claude` TUI.
  const editorTerminalTabs = [];
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      if (isTerminalTab(tab)) editorTerminalTabs.push(tab);
    }
  }
  const editorTerminalLabels = new Set(editorTerminalTabs.map((t) => t.label));
  let agentTabs = editorTerminalTabs.filter(
    (t) => persistedNames.has(t.label) || AGENT_NAME_RE.test(t.label)
  );
  if (agentTabs.length === 0 && openedHere && editorTerminalTabs.length > 0) {
    agentTabs = editorTerminalTabs;
  }

  // Collect any live handles we still hold (in-session precision) plus any
  // already-revived terminal that matches, so their processes end cleanly. The
  // "Claude N" pattern is scoped to editor tabs so we never kill a panel
  // terminal a user happened to name that way.
  const disposeTargets = new Set(owned);
  await Promise.all(
    vscode.window.terminals.map(async (t) => {
      if (disposeTargets.has(t)) return;
      if (persistedNames.has(t.name)) return void disposeTargets.add(t);
      if (AGENT_NAME_RE.test(t.name) && editorTerminalLabels.has(t.name)) {
        return void disposeTargets.add(t);
      }
      if (persistedPids.size > 0) {
        const pid = await t.processId.catch(() => undefined);
        if (typeof pid === "number" && persistedPids.has(pid)) disposeTargets.add(t);
      }
    })
  );

  // Close the editor tabs FIRST, while every tab reference is still fresh — this
  // is what actually removes the un-revived restored terminals that never showed
  // up in `vscode.window.terminals`. Closing per-tab so one stale ref can't abort
  // the rest. Then dispose the live handles as a belt-and-suspenders pass.
  for (const tab of agentTabs) {
    try {
      await vscode.window.tabGroups.close(tab, false);
    } catch (_) {}
  }

  // Reader tiles: every reader agent's terminal joins the dispose set (it lives
  // in the panel, so the tab pass above never saw it), then the tiles close.
  // Disposing a tile would kill its terminal on its own, but we don't rely on
  // that deferred path here — closeAll disposes everything itself, below.
  for (const tile of Array.from(readerTiles)) {
    if (tile.terminal) disposeTargets.add(tile.terminal);
    tile.close();
  }
  // Belt-and-suspenders: any reader tab we hold no ReaderTile for (e.g. one VS
  // Code hasn't handed to our serializer yet) is closed by its tab.
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs.filter(isReaderTab)) {
      try {
        await vscode.window.tabGroups.close(tab, false);
      } catch (_) {}
    }
  }

  for (const t of disposeTargets) {
    try {
      t.dispose();
    } catch (_) {}
  }

  owned.clear();
  restorePending.clear();
  restorePendingPids.clear();
  readerTiles.clear();
  if (extContext) {
    extContext.workspaceState.update(OWNED_KEY, []);
    extContext.workspaceState.update(PIDS_KEY, []);
    extContext.workspaceState.update(READER_TILES_KEY, []);
  }

  // Close events fire slightly after dispose; keep auto-regrid suppressed until
  // that trailing burst has drained, then clear any regrid it managed to queue.
  await sleep(400);
  closingAll = false;
  if (autoRegridTimer) {
    clearTimeout(autoRegridTimer);
    autoRegridTimer = null;
  }
}

// --- Reader mode -------------------------------------------------------------
// Each Claude agent can be shown as a readable webview tile in the editor grid
// instead of a raw terminal. The real `claude` TUI still runs — in a terminal in
// the bottom panel — and the tile renders that session's transcript JSONL (via
// src/transcript.js) and types into the terminal on the user's behalf. The
// shared contract lives in docs/reader-protocol.md.

/** workspaceState key: [{ name, pid, sessionId, cwd, ended }] for reload restore. */
const READER_TILES_KEY = "claudeTerminals.readerTiles";
/** Every live ReaderTile in this window, linked to a terminal or not. */
const readerTiles = new Set();
/** Restored tiles still waiting for VS Code to revive their panel terminal. */
const pendingTileLinks = new Set();
/** How long a restored tile waits for its terminal before saying it can't find it. */
const TILE_LINK_TIMEOUT_MS = 20000;
/** How long a new tile may sit with no transcript before we point at the terminal. */
const STARTING_HINT_MS = 20000;
/** At most one Esc per tile in this window (a double Esc means "rewind" in the TUI). */
const INTERRUPT_DEBOUNCE_MS = 1500;
/**
 * Claude Code's own session markers. A terminal inherits them when VS Code was
 * itself launched from inside a Claude session, and a `claude` that sees them
 * behaves as a child session — it wrote no transcript at all in testing, which
 * leaves a reader tile blank. `null` unsets a variable for the new terminal.
 */
const CLAUDE_ENV_UNSET = {
  CLAUDECODE: null,
  CLAUDE_CODE_CHILD_SESSION: null,
  CLAUDE_CODE_SESSION_ID: null,
  CLAUDE_CODE_ENTRYPOINT: null,
  CLAUDE_CODE_SSE_PORT: null,
};
/** Pause between pasting text and pressing Enter, so the TUI sees two events. */
const PASTE_SUBMIT_DELAY_MS = 80;
/** Slash commands that start a new transcript file (so the follower must re-find it). */
const NEW_SESSION_COMMANDS = new Set(["clear", "new", "reset", "resume", "branch"]);
/**
 * Flags with which the user's own command already picks a session. We must not
 * append `--session-id` on top (claude rejects the combination, or resumes a
 * different file than the one we'd follow), so the follower discovers the
 * newest transcript in the cwd instead.
 */
const SESSION_FLAG_RE = /(?:^|\s)(?:--session-id|--resume|-r|--continue|-c)(?:[=\s]|$)/;

/** Lazily loaded reader modules: { TranscriptFollower, listCommands } or null. */
let readerModules = null;

function readerMediaUri(...parts) {
  return vscode.Uri.joinPath(extContext.extensionUri, "media", "reader", ...parts);
}

/**
 * Load src/transcript.js + src/slashCommands.js and check the webview assets
 * exist. Only success is cached: a build where a module is missing (or throws
 * on load) keeps falling back to terminal mode, and starts working as soon as
 * the files appear on a later reload — no stale "unavailable" verdict.
 */
function loadReaderModules() {
  if (readerModules) return readerModules;
  if (!extContext) return null;
  try {
    const transcript = require("./src/transcript");
    const slash = require("./src/slashCommands");
    if (typeof transcript.TranscriptFollower !== "function") {
      throw new Error("src/transcript.js does not export TranscriptFollower");
    }
    if (!fs.existsSync(readerMediaUri("reader.html").fsPath)) {
      throw new Error("media/reader/reader.html is missing");
    }
    readerModules = {
      TranscriptFollower: transcript.TranscriptFollower,
      listCommands:
        typeof slash.listCommands === "function" ? slash.listCommands : null,
    };
    return readerModules;
  } catch (err) {
    console.warn("Agent Grid: reader mode unavailable, using terminals —", err && err.message);
    return null;
  }
}

function readerAvailable() {
  return !!loadReaderModules();
}

/**
 * The command a reader agent's terminal runs, and the session id the tile will
 * follow. We pin a fresh `--session-id` so the transcript path is known up front
 * (no guessing which new file in the project folder is ours when several agents
 * start at once). A command that already chooses a session gets null, and the
 * follower falls back to newest-file discovery.
 */
function readerLaunch(command) {
  const cmd = String(command || "").trim();
  if (!cmd || SESSION_FLAG_RE.test(cmd)) {
    return { command: cmd || command, sessionId: null };
  }
  const sessionId = crypto.randomUUID();
  return { command: `${cmd} --session-id ${sessionId}`, sessionId };
}

function makeNonce() {
  return crypto.randomBytes(18).toString("base64").replace(/[^A-Za-z0-9]/g, "");
}

/**
 * What `{{vendorUri}}` points at. reader.html loads it directly as a
 * `<script src>`, so it must be the vendored markdown library itself, not the
 * folder; we fall back to the folder URI only if that file is missing (the page
 * then renders plain text instead of markdown).
 */
function readerVendorUri() {
  const lib = readerMediaUri("vendor", "marked.min.js");
  return fs.existsSync(lib.fsPath) ? lib : readerMediaUri("vendor");
}

/** Webview options shared by new and restored tiles. */
function readerWebviewOptions() {
  return {
    enableScripts: true,
    localResourceRoots: [readerMediaUri()],
  };
}

/**
 * Build the tile's HTML from media/reader/reader.html, filling the placeholders
 * the webview builder uses. A fresh nonce per load (webview reloads included).
 * If the template can't be read we render a one-line explanation rather than a
 * blank tile, and the terminal is still one click away in the panel.
 */
function readerHtml(webview) {
  const fill = (tpl, values) =>
    Object.keys(values).reduce((s, k) => s.split(`{{${k}}}`).join(values[k]), tpl);
  try {
    const tpl = fs.readFileSync(readerMediaUri("reader.html").fsPath, "utf8");
    return fill(tpl, {
      cspSource: webview.cspSource,
      nonce: makeNonce(),
      cssUri: webview.asWebviewUri(readerMediaUri("reader.css")).toString(),
      jsUri: webview.asWebviewUri(readerMediaUri("reader.js")).toString(),
      vendorUri: webview.asWebviewUri(readerVendorUri()).toString(),
    });
  } catch (err) {
    console.error("Agent Grid: loading reader.html failed", err);
    return `<!DOCTYPE html><html><body style="font-family:sans-serif;padding:16px">
      Reader view failed to load (${escapeHtml(err && err.message)}). The agent is
      still running in the terminal panel.</body></html>`;
  }
}

function tileForTerminal(terminal) {
  if (!terminal) return null;
  for (const tile of readerTiles) if (tile.terminal === terminal) return tile;
  return null;
}

/** The tile whose tab is active (focused editor), if any. */
function activeTile() {
  for (const tile of readerTiles) {
    try {
      if (tile.panel && tile.panel.active) return tile;
    } catch (_) {}
  }
  return null;
}

/**
 * Bring an agent forward: its reader tile when it has one, else its terminal
 * (editor terminal in terminal mode). Used by the notification "take me there"
 * paths (layout has its own handles — see gridTiles). Dead handles from a reload may throw.
 */
function revealAgent(terminal, preserveFocus) {
  const tile = tileForTerminal(terminal);
  try {
    // A tile whose tab the user closed (agent kept running) stays closed: don't
    // resurrect it on every regrid, and don't pop its panel terminal either.
    if (tile) tile.reveal(!!preserveFocus);
    else terminal.show(!!preserveFocus);
  } catch (_) {}
}

/**
 * Persist every tile's identity so the WebviewPanelSerializer can re-link the
 * restored tile to its (surviving) panel terminal after a window reload. pid is
 * the sturdy key — the TUI rewrites the terminal title — with name as fallback.
 * Skipped during teardown, like persistOwnedNames' callers, so a shutdown can't
 * clobber the records with a half-disposed set.
 */
async function persistReaderTiles() {
  if (!extContext || deactivating) return;
  // Only tiles that have a tab: those are what the serializer will be handed
  // back. A closed-but-running agent is just an owned panel terminal on reload.
  const live = Array.from(readerTiles).filter((t) => !t.disposed && t.panel);
  const records = await Promise.all(
    live.map(async (t) => {
      let pid = t.pid;
      if (t.terminal) {
        pid = await Promise.resolve(t.terminal.processId).catch(() => undefined);
        if (typeof pid === "number") t.pid = pid;
      }
      return {
        tileId: t.tileId,
        name: t.name,
        pid: typeof pid === "number" ? pid : undefined,
        sessionId: t.sessionId || null,
        cwd: t.cwd || undefined,
        ended: !!t.ended,
      };
    })
  );
  if (deactivating) return;
  extContext.workspaceState.update(READER_TILES_KEY, records);
}

/**
 * One reader tile: a webview panel in the editor grid, following one Claude
 * session's transcript and typing into that session's panel terminal.
 *
 * The tile's STATE (follower, event cache, status, terminal link) is separate
 * from its PANEL, which can come and go: closing the tab detaches the panel but
 * leaves the agent running until the user picks "Stop agent", and "Reopen tile"
 * attaches a fresh panel to the same state. The tile keeps its own copy of the
 * event list (deduped by event id) so it can answer a webview `ready` at any
 * time — first load, a webview reload, a reopen, a restore — with a complete
 * `init`, without asking the follower to replay.
 */
class ReaderTile {
  /** Open a brand-new tile (state + panel) in the active editor group. */
  static create(terminal, info) {
    const tile = new ReaderTile({ ...info, terminal, fresh: true });
    tile.openPanel();
    return tile;
  }

  constructor({ tileId, name, cwd, sessionId, terminal, pid, fresh }) {
    this.tileId = tileId || crypto.randomUUID();
    this.panel = null;
    this.name = name || "Claude";
    this.cwd = cwd;
    this.sessionId = sessionId || null;
    this.terminal = terminal || null;
    this.pid = pid;
    this.follower = null;
    this.events = [];
    this.eventIndex = new Map(); // event id → index in this.events
    this.transcriptEvents = 0; // events that came from the transcript (not our notices)
    this.toolStatus = new Map(); // toolUseId → "running" | "done" | "error"
    this.lastToolId = null;
    this.status = "starting";
    this.detail = undefined;
    this.followerStatus = null; // last status the follower itself reported
    this.bellOverride = false; // status currently comes from a bell, not the transcript
    this.lastInterruptAt = 0;
    this.commands = [];
    this.ready = false;
    this.ended = false;
    this.disposed = false;
    this.quiet = false; // set by close(): closeAll handles terminals + regrid itself
    this.createdAt = Date.now();
    this.timers = new Set();
    readerTiles.add(this);

    this.startFollower();
    this.loadCommands();

    // A session that never writes a transcript (auth prompt, trust dialog, a
    // crashed CLI) would otherwise sit on "Starting" forever with no hint. Say
    // once where to look; the terminal is where that prompt is waiting.
    if (fresh) {
      this.later(STARTING_HINT_MS, () => {
        if (this.ended || !this.terminal || this.transcriptEvents > 0) return;
        if (this.status !== "starting") return;
        this.setStatus("starting", "Still starting — check the terminal");
      });
    }
  }

  /** setTimeout that dies with the tile. */
  later(ms, fn) {
    const h = setTimeout(() => {
      this.timers.delete(h);
      if (!this.disposed) fn();
    }, ms);
    this.timers.add(h);
    return h;
  }

  // --- panel ------------------------------------------------------------------

  /** Create a panel for this tile in the active editor group. */
  openPanel() {
    const panel = vscode.window.createWebviewPanel(
      READER_VIEW_TYPE,
      this.name,
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
      {
        ...readerWebviewOptions(),
        retainContextWhenHidden: true,
        enableFindWidget: true,
      }
    );
    this.attachPanel(panel);
  }

  /** Bind a panel (new, reopened, or restored by the serializer) to this state. */
  attachPanel(panel) {
    this.panel = panel;
    this.ready = false;
    try {
      panel.title = this.name;
      panel.iconPath = vscode.Uri.joinPath(extContext.extensionUri, "media", "icon.svg");
    } catch (_) {}
    panel.webview.html = readerHtml(panel.webview);
    // Handlers check the panel is still ours: after a close + reopen the old
    // panel's late events must not touch the new one's state.
    panel.webview.onDidReceiveMessage((msg) => {
      if (this.panel === panel) this.onMessage(msg);
    });
    panel.onDidDispose(() => this.onPanelDisposed(panel));
  }

  // --- transcript -----------------------------------------------------------

  startFollower() {
    const mod = loadReaderModules();
    if (!mod || !this.cwd) {
      this.addNotice("Transcript unavailable for this tile — use the terminal.");
      return;
    }
    let f;
    try {
      // With no pinned session id (the user's command resumes/continues one
      // itself) the follower discovers the newest transcript written in this
      // cwd since the agent started.
      f = new mod.TranscriptFollower(
        this.sessionId
          ? { cwd: this.cwd, sessionId: this.sessionId }
          : { cwd: this.cwd, sessionId: null, discoverSince: this.createdAt }
      );
    } catch (err) {
      console.error("Agent Grid: TranscriptFollower failed", err);
      this.addNotice("Couldn't follow this session's transcript.");
      return;
    }
    this.follower = f;
    if (typeof f.on === "function") {
      f.on("events", (evs) => this.onEvents(evs));
      f.on("reset", (evs) => this.onReset(evs));
      f.on("status", (s, detail) => this.onFollowerStatus(s, detail));
      // The follower switched files (/clear, or a resumed session continuing in
      // a new one): remember it so a reload restores the right conversation.
      f.on("session", (sid) => this.onSessionChanged(sid));
      // An EventEmitter throws on an unhandled "error" — never let a transcript
      // hiccup take the extension host down with it.
      f.on("error", (err) => console.error("Agent Grid: transcript error", err));
    }
    try {
      if (typeof f.start === "function") f.start();
    } catch (err) {
      console.error("Agent Grid: TranscriptFollower.start failed", err);
    }
  }

  onSessionChanged(sid) {
    if (this.disposed || typeof sid !== "string" || !sid || sid === this.sessionId) return;
    this.sessionId = sid;
    persistReaderTiles();
  }

  stopFollower() {
    const f = this.follower;
    this.follower = null;
    if (!f) return;
    for (const m of ["stop", "dispose", "removeAllListeners"]) {
      try {
        if (typeof f[m] === "function") f[m]();
      } catch (_) {}
    }
  }

  ingest(ev) {
    if (!ev || typeof ev !== "object") return;
    if (ev.kind === "tool" && ev.toolUseId) {
      this.toolStatus.set(ev.toolUseId, ev.status || "running");
      this.lastToolId = ev.toolUseId;
    } else if (ev.kind === "toolUpdate" && ev.toolUseId) {
      this.toolStatus.set(ev.toolUseId, ev.status || "done");
    }
    if (ev.id != null && this.eventIndex.has(ev.id)) {
      this.events[this.eventIndex.get(ev.id)] = ev;
      return;
    }
    if (ev.id != null) this.eventIndex.set(ev.id, this.events.length);
    this.events.push(ev);
  }

  clearEvents() {
    this.events = [];
    this.eventIndex.clear();
    this.toolStatus.clear();
    this.lastToolId = null;
  }

  onEvents(evs) {
    if (this.disposed || !Array.isArray(evs) || evs.length === 0) return;
    for (const ev of evs) this.ingest(ev);
    this.transcriptEvents += evs.length;
    this.post({ type: "events", events: evs });
    // New transcript activity means whatever the bell told us (a permission
    // prompt, a finished turn) has moved on — e.g. the user approved the tool in
    // the terminal. Drop the override and go back to the transcript's view.
    if (this.bellOverride) this.clearBellOverride();
  }

  onReset(evs) {
    if (this.disposed) return;
    this.clearEvents();
    for (const ev of Array.isArray(evs) ? evs : []) this.ingest(ev);
    this.transcriptEvents += this.events.length;
    const sessionId = (this.follower && this.follower.sessionId) || undefined;
    this.post({ type: "reset", events: this.events, sessionId });
    if (this.bellOverride) this.clearBellOverride();
    // /clear moved the session to a new file: remember it, so a reload restores
    // the conversation the user is actually in rather than the pre-clear one.
    this.onSessionChanged(this.follower && this.follower.sessionId);
  }

  /** The follower's own current status (it only emits on change, so ask it). */
  currentFollowerStatus() {
    const f = this.follower;
    try {
      if (f && typeof f.status === "function") return f.status();
    } catch (_) {}
    return this.followerStatus || this.status;
  }

  clearBellOverride() {
    this.bellOverride = false;
    if (this.ended) return;
    this.setStatus(this.currentFollowerStatus());
  }

  onFollowerStatus(s, detail) {
    // Accept both emit("status", status, detail) and emit("status", {status, detail}).
    if (s && typeof s === "object") {
      detail = s.detail;
      s = s.status;
    }
    if (typeof s !== "string") return;
    this.followerStatus = s;
    if (this.ended) return; // a finished session stays "done"
    // A status change from the transcript supersedes a bell-derived one.
    this.bellOverride = false;
    this.setStatus(s, detail);
  }

  setStatus(status, detail) {
    this.status = status;
    this.detail = detail;
    const msg = { type: "status", status };
    if (detail) msg.detail = detail;
    this.post(msg);
  }

  /**
   * A genuine bell from our terminal (see handleTerminalData). Claude rings both
   * when it finishes a turn and when it stops on a permission prompt; the
   * transcript tells them apart — a prompt leaves the last tool call running.
   * This is an OVERRIDE: the next transcript event or status change clears it.
   */
  onBell() {
    if (this.disposed || this.ended) return;
    const running =
      this.lastToolId && this.toolStatus.get(this.lastToolId) === "running";
    this.bellOverride = true;
    this.setStatus(running ? "needs-input" : "done");
  }

  addNotice(text) {
    const ev = { id: `ext-notice-${Date.now()}-${msgSeq++}`, kind: "notice", text, ts: Date.now() };
    this.ingest(ev);
    this.post({ type: "events", events: [ev] });
  }

  loadCommands() {
    const mod = loadReaderModules();
    if (!mod || !mod.listCommands) return;
    Promise.resolve()
      .then(() => mod.listCommands({ cwd: this.cwd }))
      .then((cmds) => {
        if (this.disposed || !Array.isArray(cmds)) return;
        this.commands = cmds;
        this.post({ type: "commands", commands: cmds });
      })
      .catch((err) => console.error("Agent Grid: listCommands failed", err));
  }

  // --- webview ↔ extension ---------------------------------------------------

  post(msg) {
    // Before `ready` the webview's script isn't listening and would drop the
    // message; everything is replayed in `init` once it is.
    if (!this.ready || this.disposed || !this.panel) return;
    try {
      this.panel.webview.postMessage(msg);
    } catch (_) {}
  }

  onMessage(msg) {
    if (!msg || typeof msg.type !== "string") return;
    switch (msg.type) {
      case "ready": {
        // Sent on first load AND whenever the webview reloads — always answer
        // with the full state so a reloaded tile isn't blank. `tileId` (and
        // `sessionId`) are for the webview to keep in its setState, which VS
        // Code hands back to our serializer after a reload — the only per-panel
        // key that survives, and unambiguous even when two tiles share a name.
        this.ready = true;
        const init = {
          type: "init",
          name: this.name,
          tileId: this.tileId,
          sessionId: this.sessionId || undefined,
          events: this.events,
          status: this.status,
          commands: this.commands,
        };
        if (this.detail) init.detail = this.detail;
        if (this.ended) init.ended = true;
        this.post(init);
        break;
      }
      case "send":
        this.send(msg.text).catch((err) =>
          console.error("Agent Grid: reader send failed", err)
        );
        break;
      case "showTerminal":
        this.showTerminal(false);
        break;
      case "interrupt":
        this.interrupt();
        break;
      case "openLink": {
        const url = String(msg.url || msg.href || "");
        // http(s) and mailto only: a transcript is model/tool output, and links
        // like file:, command: or vscode: must not be one click from executing.
        // The webview filters too; we re-check because it's the trust boundary.
        if (/^(?:https?:\/\/|mailto:)/i.test(url)) {
          try {
            vscode.env.openExternal(vscode.Uri.parse(url));
          } catch (_) {}
        }
        break;
      }
      default:
        break;
    }
  }

  /**
   * Send Esc to interrupt the running turn. Debounced: a double Esc in the TUI
   * means "rewind/edit previous message", so a key repeat or double click must
   * not turn into two. Ignored while a permission prompt is up — Esc there DENIES
   * the tool, which is never what "stop" in the tile should silently do.
   */
  interrupt() {
    if (this.status === "needs-input") return;
    const now = Date.now();
    if (now - this.lastInterruptAt < INTERRUPT_DEBOUNCE_MS) return;
    if (!this.ensureTerminal()) return;
    this.lastInterruptAt = now;
    try {
      this.terminal.sendText("\u001b", false);
    } catch (_) {}
  }

  /** True when there's a live terminal to type into; tells the user otherwise. */
  ensureTerminal() {
    if (this.terminal && !this.ended) return true;
    if (!this.ended) linkRestoredTile(this); // maybe it revived since
    this.addNotice(
      this.ended
        ? "Session ended — open a new agent to keep going."
        : "Terminal not connected yet — try again in a moment."
    );
    return false;
  }

  /**
   * Type `text` into the Claude TUI and submit it. Always a bracketed paste —
   * typed raw, every newline would be an Enter and submit line by line, and a
   * single line is safer as a paste too (the TUI won't read a leading `!` or `#`
   * keystroke-by-keystroke). ESC bytes are stripped first: they could end the
   * paste early or inject key sequences. The Enter goes separately after a pause
   * so the TUI doesn't fold it into the paste.
   */
  async send(text) {
    text = String(text == null ? "" : text)
      .replace(/\u001b/g, "")
      .replace(/\r\n?/g, "\n");
    if (!text.trim()) return;
    if (this.ended) {
      this.addNotice("Session ended — open a new agent to keep going.");
      return;
    }
    if (!this.ensureTerminal()) return;
    const terminal = this.terminal;

    const m = /^\s*\/([^\s]+)/.exec(text);
    const cmdName = m ? m[1].toLowerCase() : null;
    if (cmdName && NEW_SESSION_COMMANDS.has(cmdName) && this.follower) {
      try {
        if (typeof this.follower.expectNewSession === "function") {
          this.follower.expectNewSession(Date.now());
        }
      } catch (err) {
        console.error("Agent Grid: expectNewSession failed", err);
      }
    }
    // Menu/dialog commands (/model, /config, /cost, …) can't be driven from the
    // tile and often log nothing — worse, the open dialog swallows later input
    // until dismissed. Reveal the terminal (focus stays here) and say so.
    const interactive =
      cmdName &&
      this.commands.some(
        (c) => c && c.interactive && String(c.name || "").toLowerCase() === cmdName
      );
    if (interactive) {
      this.showTerminal(true);
      this.addNotice(`/${cmdName} opened in the terminal. Press Esc there to come back.`);
    }

    terminal.sendText("\u001b[200~" + text + "\u001b[201~", false);
    await sleep(PASTE_SUBMIT_DELAY_MS);
    if (this.terminal !== terminal || this.ended) return;
    terminal.sendText("\r", false);
  }

  showTerminal(preserveFocus) {
    if (!this.ensureTerminal()) return;
    try {
      this.terminal.show(!!preserveFocus);
    } catch (_) {}
  }

  reveal(preserveFocus) {
    if (this.disposed || !this.panel) return;
    try {
      this.panel.reveal(undefined, !!preserveFocus);
    } catch (_) {}
  }

  /** "Reopen tile": a fresh panel for this (still running) agent, then re-grid. */
  async reopen() {
    if (this.disposed) return;
    if (this.panel) return this.reveal(false);
    // Opened in the active group; the layout pass moves it into its own cell.
    this.openPanel();
    persistReaderTiles();
    try {
      await layoutAgents(Array.from(owned), { min: 2 });
    } catch (err) {
      console.error("Agent Grid: reopen tile regrid failed", err);
    }
  }

  // --- lifecycle --------------------------------------------------------------

  attachTerminal(terminal) {
    this.terminal = terminal;
    pendingTileLinks.delete(this);
    owned.add(terminal);
    // A late link clears the "not found" hint the restore timer may have shown.
    if (this.detail && this.status !== "needs-input") this.setStatus(this.currentFollowerStatus());
  }

  /** The backing terminal is gone: keep the transcript readable, mark it over. */
  markEnded(text) {
    if (this.ended || this.disposed) return;
    this.ended = true;
    this.terminal = null;
    this.bellOverride = false;
    pendingTileLinks.delete(this);
    this.stopFollower();
    if (!this.panel) {
      // Its tile was already closed (agent kept running): nothing left to show.
      this.finalize();
      persistReaderTiles();
      return;
    }
    this.addNotice(text || "Session ended");
    this.setStatus("done");
    // The webview disables its input and offers "Open terminal" on this.
    this.post({ type: "ended" });
    persistReaderTiles();
  }

  /** Close from our side (closeAll): no prompt, no regrid — caller kills terminals. */
  close() {
    this.quiet = true;
    if (!this.panel) return this.finalize();
    try {
      this.panel.dispose();
    } catch (_) {
      this.finalize();
    }
  }

  /** Forget this tile entirely. */
  finalize() {
    if (this.disposed) return;
    this.disposed = true;
    readerTiles.delete(this);
    pendingTileLinks.delete(this);
    for (const h of this.timers) clearTimeout(h);
    this.timers.clear();
    this.stopFollower();
  }

  onPanelDisposed(panel) {
    if (this.panel !== panel) return;
    this.panel = null;
    this.ready = false;
    if (this.quiet || closingAll) return this.finalize();
    // Window reload/close disposes panels too; the serializer restores them and
    // the panel terminal survives, so leave state and records untouched.
    if (deactivating) return;
    if (this.ended || !this.terminal) {
      // Nothing running behind it (or never linked): closing just closes.
      this.finalize();
      persistReaderTiles();
      scheduleAutoRegrid();
      return;
    }
    // onDidDispose can't be cancelled, so the tab is gone either way — but the
    // agent may be mid-task, so ask (non-modally) instead of killing it. Dismissing
    // keeps it running in the panel; "Reopen tile" / the Show Terminal command
    // bring it back. Deferred and re-checked so a window teardown that disposes
    // panels before `deactivating` is set never pops this prompt.
    persistReaderTiles();
    scheduleAutoRegrid();
    this.later(300, () => {
      if (deactivating || this.panel || this.ended) return;
      vscode.window
        .showWarningMessage(`${this.name}'s tile was closed.`, "Stop agent", "Reopen tile")
        .then((pick) => {
          if (this.disposed || this.panel) return;
          if (pick === "Stop agent") {
            const t = this.terminal;
            this.finalize();
            if (t) {
              try {
                t.dispose(); // onDidCloseTerminal then drops it from `owned`
              } catch (_) {}
            }
            persistReaderTiles();
          } else if (pick === "Reopen tile") {
            this.reopen().catch((err) =>
              console.error("Agent Grid: reopen tile failed", err)
            );
          }
        });
    });
  }
}

/** "Claude exited", with the exit code when VS Code reports one. */
function exitNotice(terminal) {
  const code = terminal && terminal.exitStatus && terminal.exitStatus.code;
  return typeof code === "number" ? `Claude exited (code ${code})` : "Claude exited";
}

/**
 * Re-link a restored (or not-yet-linked) tile to its panel terminal: by the pid
 * we persisted — the pty survives a reload, so it's the sturdiest key — then by
 * name, but only when exactly one unlinked terminal carries it (duplicate names
 * were how two tiles ended up typing into one terminal). Never steals a terminal
 * another tile already holds.
 */
async function linkRestoredTile(tile) {
  if (tile.terminal || tile.disposed || tile.ended) return !!tile.terminal;
  const candidates = vscode.window.terminals.filter((t) => !tileForTerminal(t));
  if (typeof tile.pid === "number") {
    for (const t of candidates) {
      const pid = await Promise.resolve(t.processId).catch(() => undefined);
      if (pid === tile.pid && !tile.terminal && !tileForTerminal(t)) {
        tile.attachTerminal(t);
        persistOwnedNames();
        return true;
      }
    }
  }
  const byName = candidates.filter((t) => t.name === tile.name && !tileForTerminal(t));
  if (byName.length === 1 && !tile.terminal) {
    tile.attachTerminal(byName[0]);
    persistOwnedNames();
    persistReaderTiles();
    return true;
  }
  return false;
}

/** Called for every terminal VS Code (re)opens: finish any pending re-links. */
function linkPendingTiles() {
  for (const tile of Array.from(pendingTileLinks)) {
    linkRestoredTile(tile).catch(() => {});
  }
}

/** Persisted tile records not yet claimed by a restored tile this session. */
function readerRecords() {
  const recs = extContext ? extContext.workspaceState.get(READER_TILES_KEY, []) : [];
  return Array.isArray(recs) ? recs.filter((r) => r && typeof r === "object") : [];
}

/**
 * Restores reader tiles across a window reload. VS Code hands us the revived
 * panel plus whatever the webview stored with setState; we find the matching
 * persisted record — by tileId, then sessionId, then pid, and by title only as a
 * last resort — never letting two panels claim one record, rebuild the tile and
 * re-link its panel terminal (which may be revived later: pending set +
 * onDidOpenTerminal hook).
 */
class ReaderTileSerializer {
  async deserializeWebviewPanel(panel, state) {
    state = state && typeof state === "object" ? state : {};
    const taken = new Set(Array.from(readerTiles).map((t) => t.tileId));
    const free = readerRecords().filter((r) => !r.tileId || !taken.has(r.tileId));
    const pick = (pred) => free.find((r) => pred(r) && !claimedRecords.has(recordKey(r)));
    const rec =
      (state.tileId && pick((r) => r.tileId === state.tileId)) ||
      (state.sessionId && pick((r) => r.sessionId === state.sessionId)) ||
      (typeof state.pid === "number" && pick((r) => r.pid === state.pid)) ||
      pick((r) => r.name === panel.title) ||
      null;
    if (rec) claimedRecords.add(recordKey(rec));
    const info = rec || { name: panel.title, tileId: state.tileId };
    try {
      panel.webview.options = readerWebviewOptions();
    } catch (_) {}
    const tile = new ReaderTile({
      tileId: info.tileId,
      name: info.name || panel.title,
      cwd: info.cwd,
      sessionId: info.sessionId,
      terminal: null,
      pid: info.pid,
    });
    tile.attachPanel(panel);
    if (info.ended) {
      tile.markEnded();
      return;
    }
    if (!(await linkRestoredTile(tile))) {
      // Stay linkable indefinitely — panel terminals can revive late (or only
      // once the panel is opened). After a while, just say so; never persist
      // "ended" for this, or the next reload would give up on a live session.
      pendingTileLinks.add(tile);
      tile.later(TILE_LINK_TIMEOUT_MS, () => {
        if (tile.terminal || tile.ended) return;
        tile.setStatus(tile.status, "Terminal not found yet — it may still be restoring");
      });
    }
  }
}

/** Keys of records already matched to a restored panel this session. */
const claimedRecords = new Set();

/** A record's identity — workspaceState may hand back fresh copies each read. */
function recordKey(r) {
  return r.tileId || `${r.name}|${r.pid}|${r.sessionId}`;
}

/**
 * Command: reveal the panel terminal behind the active reader tile — or, with no
 * tile focused, reopen a tile whose tab was closed while its agent kept running.
 */
async function toggleTileTerminal() {
  const tile = activeTile();
  if (tile) return tile.showTerminal(false);
  const detached = Array.from(readerTiles).filter((t) => !t.panel && !t.ended);
  if (detached.length === 1) return detached[0].reopen();
  if (detached.length > 1) {
    const choice = await vscode.window.showQuickPick(
      detached.map((t) => ({ label: `$(window) Reopen tile: ${t.name}`, tile: t })),
      { placeHolder: "Reopen which agent's tile?" }
    );
    if (choice) await choice.tile.reopen();
    return;
  }
  if (readerTiles.size === 1) return Array.from(readerTiles)[0].showTerminal(false);
  vscode.window.showInformationMessage("Focus a reader tile first to show its terminal.");
}

/**
 * Presets offer at most this many terminals: bigger grids are unreadable on a
 * laptop, so 7+ presets (old defaults, or a user's own) are hidden from the
 * sidebar and the quick pick. "+" and Quick Launch stay unlimited.
 */
const MAX_PRESET_TERMINALS = 6;

function presetCount(p) {
  return Array.isArray(p && p.terminals) ? p.terminals.length : (p && p.count) || 1;
}

/** The presets we offer, each with its index in the full setting array. */
function listedPresets() {
  const presets = getConfig().get("presets") || [];
  return (Array.isArray(presets) ? presets : [])
    .map((preset, index) => ({ preset, index }))
    .filter((e) => e.preset && presetCount(e.preset) <= MAX_PRESET_TERMINALS);
}

/** Sidebar webview: preset buttons, styled from the editor theme's own colors. */
class PresetsViewProvider {
  constructor(context) {
    this.context = context;
  }

  resolveWebviewView(webviewView) {
    this.view = webviewView;
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = this.html();

    webviewView.webview.onDidReceiveMessage((msg) => {
      if (msg && msg.type === "open" && typeof msg.index === "number") {
        // Indices are into the full setting; only listed presets are openable.
        const entry = listedPresets().find((e) => e.index === msg.index);
        const preset = entry && entry.preset;
        if (preset) {
          openPreset(preset).catch((err) =>
            console.error("Agent Grid: openPreset failed", err)
          );
        }
      } else if (msg && msg.type === "addTerminal") {
        addTerminal().catch((err) =>
          console.error("Agent Grid: addTerminal failed", err)
        );
      } else if (
        msg &&
        msg.type === "setAgent" &&
        (msg.agent === "codex" || msg.agent === "claude")
      ) {
        getConfig()
          .update("agent", msg.agent, vscode.ConfigurationTarget.Global)
          .catch((err) => console.error("Agent Grid: setAgent failed", err));
      } else if (msg && msg.type === "rearrange") {
        Promise.resolve(rearrangeGrid()).catch((err) =>
          console.error("Agent Grid: rearrange failed", err)
        );
      } else if (msg && msg.type === "rearrangeAll") {
        Promise.resolve(rearrangeAllEditors()).catch((err) =>
          console.error("Agent Grid: rearrangeAll failed", err)
        );
      } else if (msg && msg.type === "closeAll") {
        closeAll().catch((err) =>
          console.error("Agent Grid: closeAll failed", err)
        );
      } else if (msg && msg.type === "settings") {
        vscode.commands.executeCommand(
          "workbench.action.openSettings",
          "claudeTerminals.presets"
        );
      }
    });

    // Re-render when presets change.
    const sub = vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("claudeTerminals")) {
        webviewView.webview.html = this.html();
      }
    });
    webviewView.onDidDispose(() => sub.dispose());
  }

  html() {
    const maxCols = Math.max(1, Number(getConfig().get("maxColumns")) || 3);
    const agent = selectedAgent();
    const agentLabel = selectedAgentLabel();
    const rows = listedPresets()
      .map(({ preset: p, index: i }) => {
        const name = escapeHtml(p.name || `Preset ${i + 1}`);
        const count = presetCount(p);
        return `<button class="preset" data-index="${i}" title="${name} (${count} terminals)" aria-label="${name}, ${count} terminals">
          ${gridPreview(count, maxCols)}
          <span class="name">${name}</span>
        </button>`;
      })
      .join("");

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<style>
  /* Everything maps onto the editor theme's own tokens (sidebar, buttons,
     lists, focus), so the view matches dark, grey and light themes alike.
     The fallbacks only matter outside VS Code (e.g. a static preview). */
  :root {
    --bg: var(--vscode-sideBar-background, var(--vscode-editor-background, transparent));
    --fg: var(--vscode-sideBar-foreground, var(--vscode-foreground, CanvasText));
    --muted: var(--vscode-descriptionForeground, GrayText);
    --line: var(--vscode-sideBarSectionHeader-border, var(--vscode-widget-border, var(--vscode-panel-border, rgba(128, 128, 128, 0.35))));
    --hover: var(--vscode-list-hoverBackground, rgba(128, 128, 128, 0.12));
    --active: var(--vscode-list-activeSelectionBackground, rgba(128, 128, 128, 0.22));
    --accent: var(--vscode-focusBorder, var(--fg));
    --well: var(--vscode-input-background, rgba(128, 128, 128, 0.08));
    --btn-bg: var(--vscode-button-background);
    --btn-fg: var(--vscode-button-foreground);
    --btn-hover: var(--vscode-button-hoverBackground, var(--vscode-button-background));
    --btn2-bg: var(--vscode-button-secondaryBackground, transparent);
    --btn2-fg: var(--vscode-button-secondaryForeground, var(--fg));
    --btn2-hover: var(--vscode-button-secondaryHoverBackground, var(--hover));
    --tile: var(--vscode-descriptionForeground, GrayText);
  }
  * { box-sizing: border-box; }
  /* Fills whatever height the view is given: switch + add on top, footer
     pinned to the bottom, and the preset rows flexing between them (28px when
     the view is short, up to 80px when tall) so there's no dead space above
     the Running view. */
  html, body { height: 100%; }
  body {
    display: flex;
    flex-direction: column;
    margin: 0;
    padding: 8px 10px;
    overflow: hidden;
    background: var(--bg);
    color: var(--fg);
    font-family: var(--vscode-font-family, system-ui, sans-serif);
    font-size: var(--vscode-font-size, 13px);
  }
  button { font-family: inherit; font-size: inherit; }
  button:focus-visible {
    outline: 1px solid var(--vscode-focusBorder);
    outline-offset: 1px;
  }
  .agent-switch {
    flex: none;
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 2px;
    margin: 0 0 6px;
    padding: 2px;
    border: 1px solid var(--line);
    border-radius: 6px;
    background: var(--well);
  }
  .agent-option {
    padding: 3px 6px;
    border: 0;
    border-radius: 4px;
    background: transparent;
    color: var(--muted);
    cursor: pointer;
    font-size: 11px;
    font-weight: 600;
    line-height: 16px;
  }
  .agent-option:hover { color: var(--fg); }
  .agent-option.active {
    background: var(--btn-bg, var(--active));
    color: var(--btn-fg, var(--fg));
  }
  .add {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    width: 100%;
    height: 26px;
    padding: 0 10px;
    margin: 0 0 8px;
    background: var(--btn2-bg);
    color: var(--btn2-fg);
    border: 1px dashed var(--line);
    border-radius: 6px;
    cursor: pointer;
    font-size: 12px;
    font-weight: 600;
    transition: background 0.12s ease, border-color 0.12s ease;
  }
  .add:hover { background: var(--btn2-hover); border-color: var(--accent); }
  .add:active { background: var(--active); }
  .add .plus { font-size: 14px; line-height: 1; }
  .presets {
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
    overflow-y: auto; /* only if even 28px rows don't fit */
  }
  .preset {
    flex: 1 1 0;
    min-height: 28px;
    max-height: 80px;
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    padding: 4px 10px;
    background: transparent;
    color: var(--fg);
    border: 1px solid var(--line);
    border-radius: 6px;
    cursor: pointer;
    text-align: left;
    transition: background 0.12s ease, border-color 0.12s ease;
  }
  .preset:hover {
    background: var(--hover);
    border-color: var(--accent);
  }
  .preset:active { background: var(--active); }
  .name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }
  /* The thumbnail scales with its row: 18px tall in a 28px row, up to 40px. */
  .grid {
    display: flex;
    flex-direction: column;
    gap: 1px;
    height: clamp(18px, 60%, 40px);
    aspect-ratio: 4 / 3;
    padding: 2px;
    flex: none;
    border: 1px solid var(--line);
    border-radius: 3px;
    background: var(--well);
  }
  .tile-row {
    display: flex;
    gap: 1px;
    flex: 1;
    min-height: 0;
  }
  .tile {
    flex: 1;
    min-width: 0;
    border-radius: 1px;
    background: var(--tile);
    opacity: 0.7;
  }
  .preset:hover .grid { border-color: var(--accent); }
  .preset:hover .tile { background: var(--fg); opacity: 1; }
  .footer {
    flex: none;
    display: flex;
    gap: 4px;
    margin-top: 8px;
    padding-top: 8px;
    border-top: 1px solid var(--line);
  }
  .link {
    flex: 1 1 0;
    min-width: 0;
    height: 22px;
    padding: 0 4px;
    background: transparent;
    color: var(--muted);
    border: 1px solid var(--line);
    border-radius: 4px;
    cursor: pointer;
    font-size: 11px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .link:hover { color: var(--fg); background: var(--hover); border-color: var(--accent); }
  .empty { color: var(--muted); padding: 4px 2px; }
</style>
</head>
<body>
  <div class="agent-switch" aria-label="Terminal agent">
    <button class="agent-option ${agent === "codex" ? "active" : ""}" data-agent="codex" aria-pressed="${agent === "codex"}">Codex</button>
    <button class="agent-option ${agent === "claude" ? "active" : ""}" data-agent="claude" aria-pressed="${agent === "claude"}">Claude</button>
  </div>
  <button class="add" id="add" title="Open one more ${agentLabel} terminal and re-tile the grid">
    <span class="plus">+</span> Add ${agentLabel} terminal
  </button>
  <div class="presets">${rows || '<div class="empty">No presets. Click “Edit”.</div>'}</div>
  <div class="footer">
    <button class="link" id="rearrange" title="Rearrange grid: re-tile the agent terminals this extension opened">Regrid</button>
    <button class="link" id="rearrangeAll" title="Grid all tabs: every tab in the editor area — chats, terminals, files">Grid all</button>
    <button class="link" id="close" title="Close all the agent terminals this extension opened">Close all</button>
    <button class="link" id="edit" title="Edit presets in Settings">Edit</button>
  </div>
  <script>
    const vscode = acquireVsCodeApi();
    document.querySelectorAll('.agent-option[data-agent]').forEach((btn) => {
      btn.addEventListener('click', () => {
        vscode.postMessage({ type: 'setAgent', agent: btn.dataset.agent });
      });
    });
    document.getElementById('add').addEventListener('click', () => {
      vscode.postMessage({ type: 'addTerminal' });
    });
    document.querySelectorAll('.preset').forEach((btn) => {
      btn.addEventListener('click', () => {
        vscode.postMessage({ type: 'open', index: Number(btn.dataset.index) });
      });
    });
    document.getElementById('rearrange').addEventListener('click', () => {
      vscode.postMessage({ type: 'rearrange' });
    });
    document.getElementById('rearrangeAll').addEventListener('click', () => {
      vscode.postMessage({ type: 'rearrangeAll' });
    });
    document.getElementById('close').addEventListener('click', () => {
      vscode.postMessage({ type: 'closeAll' });
    });
    document.getElementById('edit').addEventListener('click', () => {
      vscode.postMessage({ type: 'settings' });
    });
  </script>
</body>
</html>`;
  }
}

/**
 * Split `n` tiles into per-row counts the same way buildGridLayout() does, so
 * the sidebar preview matches the grid the preset will actually open.
 */
function gridRowCounts(n, maxCols) {
  const cap = Math.max(1, maxCols);
  const numRows = Math.max(1, Math.ceil(n / cap));
  const base = Math.floor(n / numRows);
  let extra = n % numRows;
  const counts = [];
  for (let r = 0; r < numRows; r++) {
    counts.push(base + (extra > 0 ? 1 : 0));
    if (extra > 0) extra--;
  }
  return counts;
}

/** A tiny grid-of-tiles thumbnail mirroring the layout this preset opens. */
function gridPreview(count, maxCols) {
  const rows = gridRowCounts(count, maxCols)
    .map((inRow) => {
      const tiles = Array.from({ length: inRow }, () => '<i class="tile"></i>').join("");
      return `<span class="tile-row">${tiles}</span>`;
    })
    .join("");
  return `<span class="grid" aria-hidden="true">${rows}</span>`;
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// --- Running view: what each agent is doing --------------------------------
// A native TreeView rather than a second webview: it picks up the editor theme
// for free (rows, hover, selection, icons, light themes), gives inline row
// actions and keyboard nav without any HTML, and costs nothing while hidden.
// The task line comes from the terminal title the agent sets (OSC 0/2, see
// src/terminalTitle.js); status comes from the hook / bell events
// (announceAgentEvent) plus the title's spinner glyph. Other windows' agents
// ride along in the heartbeat files, so "All projects" spans every window of
// this editor app (the files are namespaced by APP_KEY, so VS Code and Cursor
// never see each other's).

const terminalTitle = require("./src/terminalTitle");

/** terminal → partial OSC sequence carried over to its next output chunk. */
const titleTails = new Map();
/** terminal → latest task one-liner taken from its title. */
const agentTasks = new Map();
/** terminal → "working" | "needs-input" | "done" | "idle" | "exited" (absent = idle). */
const agentStatuses = new Map();
/** workspaceState key: "project" | "all" — which agents the Running view lists. */
const RUNNING_SCOPE_KEY = "claudeTerminals.runningScope";
const RUNNING_REFRESH_MS = 200;
const RUNNING_STATUS_LABELS = {
  working: "Working",
  "needs-input": "Needs input",
  done: "Done",
  idle: "Idle",
  exited: "Agent exited",
};

/**
 * Called from handleTerminalData for every chunk of one of our terminals.
 * Keeps the newest meaningful title as the agent's task line. A spinner glyph,
 * or a new task title that isn't marked idle, means a turn is under way —
 * that's how a "done" agent flips back to working when you send it more.
 * A bare shell title means the agent quit ("exited"); any other title after
 * that means one is running again.
 */
function trackTerminalTitle(terminal, data) {
  if (!data) return;
  try {
    const prevTail = titleTails.get(terminal) || "";
    if (!prevTail && data.indexOf("\u001b") === -1) return; // fast path: no escapes
    const { titles, tail } = terminalTitle.parseOscTitles(prevTail, data);
    if (tail) titleTails.set(terminal, tail);
    else titleTails.delete(terminal);
    if (!titles.length) return;
    const raw = titles[titles.length - 1];
    lastOscTitles.set(terminal, raw);
    if (terminalTitle.isShellTitle(raw)) {
      setRunningStatus(terminal, "exited");
      return;
    }
    if (agentStatuses.get(terminal) === "exited") setRunningStatus(terminal, "idle");
    const { text, glyph } = terminalTitle.cleanTitle(raw, [
      terminal.name,
      agentDisplayName(terminal),
    ]);
    if (text && text !== agentTasks.get(terminal)) {
      agentTasks.set(terminal, text);
      runningView.scheduleRefresh();
      if (glyph !== "idle") setRunningStatus(terminal, "working");
    }
    turnTimer.spinner(terminal, glyph === "working", Date.now());
    // Claude repaints its spinner frame constantly; only a status change
    // refreshes (setRunningStatus is a no-op when nothing changed).
    if (glyph === "working") setRunningStatus(terminal, "working");
  } catch (err) {
    console.error("Agent Grid: title tracking failed", err);
  }
}

/** Record an agent's status (from hooks, the bell, or its title) for the Running view. */
function setRunningStatus(terminal, status) {
  if (!terminal || (agentStatuses.get(terminal) || "idle") === status) return;
  agentStatuses.set(terminal, status);
  runningView.scheduleRefresh();
}

/**
 * The folder an agent runs in: the shell's live cwd when shell integration
 * reports it, else the cwd we created its terminal with, else the window's
 * folder (we pass `cwd: undefined` when launching into the workspace, and a
 * terminal opened in this window without a cwd starts there too — assumed, not
 * checked, for terminals with neither shell integration nor a creation cwd).
 */
function agentCwd(terminal) {
  try {
    const live = terminal.shellIntegration && uriPath(terminal.shellIntegration.cwd);
    if (live) return live;
    const c = terminal.creationOptions && terminal.creationOptions.cwd;
    if (typeof c === "string" && c) return c;
    if (c && c.fsPath) return c.fsPath;
  } catch (_) {}
  return currentFolder() || null;
}

/** Whether `cwd` is `folder` or somewhere inside it. */
function inFolder(cwd, folder) {
  if (!cwd || !folder) return false;
  const rel = path.relative(folder, cwd);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** A Uri's (or plain string's) filesystem path, or null. */
function uriPath(u) {
  if (!u) return null;
  if (typeof u === "string") return u;
  return typeof u.fsPath === "string" && u.fsPath ? u.fsPath : null;
}

// --- Agent detection ---------------------------------------------------------
// Adoption (tryAdopt) only recognizes terminals by what we stamped on them at
// launch, which a Cursor restart wipes for older launches ("zsh" tab, new
// shell, no env id) and which never exists for an agent typed by hand. So any
// terminal that is seen running `claude` / `codex` counts as an agent: shell
// integration reporting the command line, a Claude Code title over OSC, or a
// tab already named after the CLI. One signal is enough. Detected terminals
// join `owned` (Running view, Regrid, Close all) only when their cwd is inside
// this window's folder, so another project's agent opened here stays out.

/** terminal → "Claude (resumed) 2" style label (see agentDisplayName). */
const detectedLabels = new WeakMap();
/** terminal → how it was detected, for diagnostics. */
const detectedVia = new WeakMap();
/** terminal → why a detection was refused (cwd outside the folder), for diagnostics. */
const detectSkipped = new WeakMap();
/** terminal → newest raw OSC title seen, for diagnostics. */
const lastOscTitles = new WeakMap();
/** Partial OSC carried between chunks of a terminal we don't own yet. */
const foreignTitleTails = new WeakMap();
/** Shell executions that launched an agent, so their end marks it exited. */
const agentExecutions = new WeakSet();

/**
 * "claude" / "codex" when a shell command line launches that CLI, else null.
 * Looks past leading `VAR=value` assignments and transparent wrappers
 * (`env`, `command`, `exec`, `noglob`, `nocorrect`, `time`), then defers to
 * isClaudeCommand / isCodexCommand (bare name or a path, any arguments, so
 * `claude --resume` counts).
 */
function agentCommandKind(command) {
  let cmd = String(command || "").trim();
  const prefix =
    /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S*)|env|command|exec|noglob|nocorrect|time)\s+/;
  for (let i = 0; i < 16; i++) {
    const m = cmd.match(prefix);
    if (!m) break;
    cmd = cmd.slice(m[0].length);
  }
  if (isClaudeCommand(cmd)) return "claude";
  if (isCodexCommand(cmd)) return "codex";
  return null;
}

/** The agent a tab name alone identifies ("claude", "Claude Code", "✳ …"), or null. */
function agentKindFromName(name) {
  const n = String(name || "").trim();
  if (/^codex$/i.test(n)) return "codex";
  if (/^claude$/i.test(n) || terminalTitle.isClaudeTitle(n)) return "claude";
  return null;
}

/** Lowest free "Claude (resumed) N" / "Codex (resumed) N" label among owned terminals. */
function nextDetectedLabel(kind) {
  const base = kind === "codex" ? "Codex (resumed)" : "Claude (resumed)";
  const used = new Set();
  for (const t of owned) {
    const label = detectedLabels.get(t);
    if (label && label.startsWith(base + " ")) used.add(Number(label.slice(base.length + 1)));
  }
  let n = 1;
  while (used.has(n)) n++;
  return `${base} ${n}`;
}

/**
 * Treat `terminal` as a `kind` agent (signal `via`): add it to `owned` when its
 * cwd (`cwdHint`, e.g. the shell execution's, else agentCwd) is inside this
 * window's folder — or when the window has no folder at all. Returns whether
 * it's owned afterwards. Only terminals actually running claude / codex get
 * here, so Close all disposing them matches what the user launched them for.
 */
function detectAgent(terminal, kind, via, cwdHint) {
  if (!terminal || terminal.exitStatus !== undefined) return false;
  if (owned.has(terminal)) return true;
  const folder = currentFolder();
  const cwd = uriPath(cwdHint) || agentCwd(terminal);
  if (folder && !inFolder(cwd, folder)) {
    const why = `${kind} seen via ${via}, but cwd ${cwd || "(unknown)"} is outside ${folder}`;
    if (detectSkipped.get(terminal) !== why) {
      detectSkipped.set(terminal, why);
      log(`[${terminal.name}] not listed: ${why}`);
    }
    return false;
  }
  detectSkipped.delete(terminal);
  detectedVia.set(terminal, via);
  detectedLabels.set(terminal, nextDetectedLabel(kind));
  owned.add(terminal);
  log(`[${terminal.name}] detected ${kind} agent via ${via} (cwd ${cwd || "(unknown)"}) as "${agentDisplayName(terminal)}"`);
  logTerminalDiagnostics(`after detecting "${terminal.name}"`);
  persistOwnedNames();
  writeHeartbeat();
  runningView.scheduleRefresh();
  return true;
}

/**
 * Title signal for a terminal we don't own: parse its OSC titles (cheap — a
 * chunk with no "ESC ]" is skipped unless a split sequence is pending) and
 * detect it once one is a Claude Code title. On detection the pending partial
 * is handed to trackTerminalTitle so the same chunk still sets the task line.
 */
function detectFromTitle(terminal, data) {
  if (!data) return false;
  try {
    const prevTail = foreignTitleTails.get(terminal) || "";
    if (!prevTail && data.indexOf("\u001b]") === -1) {
      if (data.endsWith("\u001b")) foreignTitleTails.set(terminal, "\u001b");
      return false;
    }
    const { titles, tail } = terminalTitle.parseOscTitles(prevTail, data);
    if (tail) foreignTitleTails.set(terminal, tail);
    else foreignTitleTails.delete(terminal);
    if (!titles.length) return false;
    lastOscTitles.set(terminal, titles[titles.length - 1]);
    if (!titles.some((t) => terminalTitle.isClaudeTitle(t))) return false;
    if (!detectAgent(terminal, "claude", `title "${titles[titles.length - 1]}"`, null)) return false;
    foreignTitleTails.delete(terminal);
    if (prevTail) titleTails.set(terminal, prevTail);
    return true;
  } catch (err) {
    console.error("Agent Grid: title detection failed", err);
    return false;
  }
}

/**
 * Name signal: a tab already titled after the CLI (an agent running when we
 * activate, or a host that names tabs after the foreground process). The
 * stable shell-integration API has no "current execution" to inspect, so this
 * stands in for it at activation, on open, and on each heartbeat tick.
 */
function detectFromName(terminal) {
  if (!terminal || owned.has(terminal)) return false;
  const kind = agentKindFromName(terminal.name);
  return kind ? detectAgent(terminal, kind, `tab name "${terminal.name}"`, null) : false;
}

/**
 * Diagnostics (claudeTerminals.diagnostics): one line per terminal with what
 * detection sees — so a missed agent can be explained from the Output log.
 */
async function logTerminalDiagnostics(reason) {
  try {
    if (!outputChannel || !getConfig().get("diagnostics", false)) return;
    const folder = currentFolder();
    const terminals = Array.from(vscode.window.terminals || []);
    // Resolve pids up front so concurrent dumps don't interleave their lines.
    const pids = await Promise.all(
      terminals.map((t) => Promise.resolve(t.processId).catch(() => undefined))
    );
    log(
      `terminals (${reason}): ${terminals.length}, folder ${folder || "(none)"}, ` +
        `onDidWriteTerminalData ${typeof vscode.window.onDidWriteTerminalData === "function"}, ` +
        `onDidStartTerminalShellExecution ${typeof vscode.window.onDidStartTerminalShellExecution === "function"}`
    );
    terminals.forEach((t, i) => {
      const pid = pids[i];
      const si = t.shellIntegration;
      const opts = t.creationOptions || {};
      const cwd = agentCwd(t);
      let why;
      if (owned.has(t)) {
        const how = detectedVia.get(t) ? `detected via ${detectedVia.get(t)}` : "launched/adopted";
        why =
          !folder || inFolder(cwd, folder)
            ? `listed as "${agentDisplayName(t)}" (${how})`
            : `owned but cwd ${cwd} is outside the folder: listed only under All projects (${how})`;
      } else {
        why = `not listed: ${
          detectSkipped.get(t) ||
          "no agent signal yet (no claude/codex command via shell integration, no Claude title, name not claude/codex/Claude N, no persisted name/pid/env id)"
        }`;
      }
      log(
        `  ${JSON.stringify(t.name)} creationName=${JSON.stringify(opts.name || null)} envId=${!!envAgentId(t)} ` +
          `pid=${pid} shellIntegration=${!!si} siCwd=${(si && uriPath(si.cwd)) || null} ` +
          `lastTitle=${JSON.stringify(lastOscTitles.get(t) || null)} owned=${owned.has(t)} → ${why}`
      );
    });
  } catch (err) {
    console.error("Agent Grid: terminal diagnostics failed", err);
  }
}

/** This window's agents in heartbeat form, for other windows' Running view. */
function runningHeartbeatAgents() {
  return Array.from(owned)
    .slice(0, 50)
    .map((t) => ({
      name: agentDisplayName(t),
      cwd: agentCwd(t),
      task: agentTasks.get(t) || null,
      status: agentStatuses.get(t) || "idle",
    }));
}

class RunningViewProvider {
  constructor() {
    this.emitter = new vscode.EventEmitter();
    this.onDidChangeTreeData = this.emitter.event;
    this.scope = "project";
    this.view = null;
    this.timer = null;
    this.lastSig = "";
  }

  attach(context) {
    this.context = context;
    this.scope = context.workspaceState.get(RUNNING_SCOPE_KEY, "project") === "all" ? "all" : "project";
    vscode.commands.executeCommand("setContext", RUNNING_SCOPE_KEY, this.scope);
    this.view = vscode.window.createTreeView("claudeTerminals.runningView", {
      treeDataProvider: this,
    });
    this.updateChrome(null);
    const forget = (t) => {
      titleTails.delete(t);
      agentTasks.delete(t);
      agentStatuses.delete(t);
      this.scheduleRefresh();
    };
    context.subscriptions.push(
      this.view,
      this.emitter,
      vscode.commands.registerCommand("claudeTerminals.running.reveal", (el) => {
        if (el && el.terminal && owned.has(el.terminal)) el.terminal.show(false);
      }),
      vscode.commands.registerCommand("claudeTerminals.running.close", (el) => {
        // onDidCloseTerminal then drops it from `owned`, the grid and this view.
        if (el && el.terminal && owned.has(el.terminal)) el.terminal.dispose();
      }),
      vscode.commands.registerCommand("claudeTerminals.running.showAll", () =>
        this.setScope("all")
      ),
      vscode.commands.registerCommand("claudeTerminals.running.showProject", () =>
        this.setScope("project")
      ),
      // Adoption after a reload is async, so the heartbeat tick also re-checks.
      vscode.window.onDidOpenTerminal(() => this.scheduleRefresh()),
      vscode.window.onDidCloseTerminal(forget),
      this.view.onDidChangeVisibility((e) => {
        if (e.visible) this.refresh();
      }),
      {
        dispose: () => {
          if (this.timer) clearTimeout(this.timer);
          this.timer = null;
        },
      }
    );
  }

  setScope(scope) {
    this.scope = scope;
    if (this.context) this.context.workspaceState.update(RUNNING_SCOPE_KEY, scope);
    vscode.commands.executeCommand("setContext", RUNNING_SCOPE_KEY, scope);
    this.refresh();
  }

  /** Coalesce bursts (a grid opening, status flips) into one repaint. */
  scheduleRefresh() {
    if (!this.view || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.refresh();
    }, RUNNING_REFRESH_MS);
  }

  refresh() {
    this.lastSig = "";
    this.emitter.fire(undefined);
  }

  /**
   * Heartbeat-timer hook (every 2s): repaint only when the view is visible and
   * the rows changed — other windows' agents, or terminals adopted after a
   * reload that never fired an event we listen to.
   */
  tick() {
    if (!this.view || !this.view.visible) return;
    try {
      const sig = JSON.stringify(this.rows().map((r) => [r.name, r.cwd, r.task, r.status, r.local]));
      if (this.lastSig && sig !== this.lastSig) this.emitter.fire(undefined);
      this.lastSig = sig;
    } catch (err) {
      console.error("Agent Grid: running view tick failed", err);
    }
  }

  /** Flat agent rows for the current scope: this window's live ones, then other windows'. */
  rows() {
    const folder = currentFolder();
    const all = this.scope === "all";
    const local = Array.from(owned)
      .map((t) => ({
        kind: "agent",
        local: true,
        terminal: t,
        name: agentDisplayName(t),
        cwd: agentCwd(t),
        task: agentTasks.get(t) || null,
        status: agentStatuses.get(t) || "idle",
      }))
      .filter((r) => all || !folder || inFolder(r.cwd, folder));
    const remote = [];
    for (const w of readLiveWindows()) {
      if (!w || w.winId === WIN_ID || !Array.isArray(w.agents)) continue;
      for (const a of w.agents) {
        if (!a || typeof a.name !== "string") continue;
        const cwd = typeof a.cwd === "string" && a.cwd ? a.cwd : w.folder || null;
        if (!all && !inFolder(cwd, folder)) continue;
        remote.push({
          kind: "agent",
          local: false,
          name: a.name,
          cwd,
          task: typeof a.task === "string" ? a.task : null,
          status: RUNNING_STATUS_LABELS[a.status] ? a.status : "idle",
        });
      }
    }
    return local.concat(remote);
  }

  updateChrome(empty) {
    if (!this.view) return;
    this.view.description = this.scope === "all" ? "All projects" : "This project";
    this.view.message = empty
      ? this.scope === "all"
        ? "No agents running in any window."
        : "No agents running for this project."
      : undefined;
  }

  getChildren(el) {
    if (el) return el.children || [];
    try {
      const rows = this.rows();
      this.lastSig = JSON.stringify(rows.map((r) => [r.name, r.cwd, r.task, r.status, r.local]));
      this.updateChrome(rows.length === 0);
      if (this.scope === "project") {
        const local = rows.filter((r) => r.local);
        const remote = rows.filter((r) => !r.local);
        if (!remote.length) return local;
        return local.concat({
          kind: "group",
          id: "running:other-windows",
          label: "Other windows",
          description: String(remote.length),
          tooltip: "Agents for this project running in another window",
          icon: "multiple-windows",
          children: remote,
        });
      }
      // All projects: one group per folder, this window's folder first.
      const folder = currentFolder();
      const byCwd = new Map();
      for (const r of rows) {
        const key = r.cwd || "";
        if (!byCwd.has(key)) byCwd.set(key, []);
        byCwd.get(key).push(r);
      }
      return Array.from(byCwd.entries())
        .sort(([a], [b]) => {
          const ah = inFolder(a, folder) ? 0 : 1;
          const bh = inFolder(b, folder) ? 0 : 1;
          return ah - bh || path.basename(a).localeCompare(path.basename(b)) || a.localeCompare(b);
        })
        .map(([cwd, children]) => ({
          kind: "group",
          id: `running:folder:${cwd}`,
          label: cwd ? path.basename(cwd) || cwd : "(no folder)",
          description: cwd ? cwd.replace(os.homedir(), "~") : undefined,
          tooltip: cwd || "Unknown folder",
          icon: "folder",
          children,
        }));
    } catch (err) {
      console.error("Agent Grid: running view failed", err);
      return [];
    }
  }

  getTreeItem(el) {
    if (el.kind === "group") {
      const item = new vscode.TreeItem(
        el.label,
        vscode.TreeItemCollapsibleState.Expanded
      );
      item.id = el.id;
      item.description = el.description;
      item.tooltip = el.tooltip;
      item.iconPath = new vscode.ThemeIcon(el.icon);
      return item;
    }
    const statusLabel = RUNNING_STATUS_LABELS[el.status] || "Idle";
    const item = new vscode.TreeItem(el.name, vscode.TreeItemCollapsibleState.None);
    // A stale task line would read as if the agent were still on it.
    item.description = el.status === "exited" ? statusLabel : el.task || statusLabel;
    item.tooltip = [
      `${el.name} · ${statusLabel}`,
      el.task,
      el.cwd ? `Folder: ${el.cwd}` : null,
      el.local ? "Click to show this terminal" : "Running in another window",
    ]
      .filter(Boolean)
      .join("\n");
    item.iconPath = runningStatusIcon(el.status);
    item.contextValue = el.local ? "runningAgent" : "runningAgentRemote";
    if (el.local) {
      item.command = {
        command: "claudeTerminals.running.reveal",
        title: "Show Terminal",
        arguments: [el],
      };
    }
    return item;
  }
}

/** Theme-colored codicon for a status; `~spin` animates the working one. */
function runningStatusIcon(status) {
  if (status === "working") return new vscode.ThemeIcon("loading~spin");
  if (status === "needs-input") {
    return new vscode.ThemeIcon("bell-dot", new vscode.ThemeColor("list.warningForeground"));
  }
  if (status === "done") {
    return new vscode.ThemeIcon("pass", new vscode.ThemeColor("testing.iconPassed"));
  }
  if (status === "exited") return new vscode.ThemeIcon("circle-slash");
  return new vscode.ThemeIcon("circle-outline");
}

const runningView = new RunningViewProvider();

// --- Cross-window overflow routing helpers ---------------------------------

function heartbeatPath(id) {
  return path.join(os.tmpdir(), `${HB_PREFIX}${id}.json`);
}

function messagePrefixFor(id) {
  return `${MSG_PREFIX}${id}-`;
}

/** fsPath of this window's first workspace folder, or undefined. */
function currentFolder() {
  return (
    (vscode.workspace.workspaceFolders &&
      vscode.workspace.workspaceFolders[0] &&
      vscode.workspace.workspaceFolders[0].uri.fsPath) ||
    undefined
  );
}

function sameFolder(a, b) {
  return (a || "") === (b || "");
}

/** Publish this window's identity + terminal count so other windows can find it. */
function writeHeartbeat() {
  if (!WIN_ID) return;
  try {
    const threshold = Math.max(
      0,
      Number(getConfig().get("spilloverThreshold")) || 0
    );
    fs.writeFileSync(
      heartbeatPath(WIN_ID),
      JSON.stringify({
        winId: WIN_ID,
        folder: currentFolder(),
        count: owned.size,
        threshold,
        order: WIN_ORDER,
        // What this window's agents are doing, for other windows' Running view.
        agents: runningHeartbeatAgents(),
        at: Date.now(),
      })
    );
  } catch (_) {}
}

/** Read every live (non-stale) window heartbeat; reap stale ones as we go. */
function readLiveWindows() {
  const dir = os.tmpdir();
  let files;
  try {
    files = fs.readdirSync(dir);
  } catch (_) {
    return [];
  }
  const now = Date.now();
  const out = [];
  for (const f of files) {
    if (!f.startsWith(HB_PREFIX) || !f.endsWith(".json")) continue;
    const p = path.join(dir, f);
    try {
      const w = JSON.parse(fs.readFileSync(p, "utf8"));
      if (!w || !w.winId) continue;
      if (now - (w.at || 0) > HB_TTL_MS) {
        try {
          fs.unlinkSync(p);
        } catch (_) {}
        continue;
      }
      out.push(w);
    } catch (_) {}
  }
  return out;
}

/** Drop a message file asking window `winId` to open + grid these specs. */
function sendToWindow(winId, specs) {
  try {
    const seq = `${Date.now()}-${msgSeq++}`;
    fs.writeFileSync(
      path.join(os.tmpdir(), `${messagePrefixFor(winId)}${seq}.json`),
      JSON.stringify({ at: Date.now(), specs })
    );
  } catch (err) {
    console.error("Agent Grid: sendToWindow failed", err);
  }
}

/** Delete message files addressed to dead windows so tmpdir doesn't accrete. */
function reapOrphanMessages() {
  const dir = os.tmpdir();
  let files;
  try {
    files = fs.readdirSync(dir);
  } catch (_) {
    return;
  }
  const now = Date.now();
  for (const f of files) {
    if (!f.startsWith(MSG_PREFIX) || !f.endsWith(".json")) continue;
    const p = path.join(dir, f);
    try {
      const m = JSON.parse(fs.readFileSync(p, "utf8"));
      if (now - ((m && m.at) || 0) > MSG_TTL_MS) fs.unlinkSync(p);
    } catch (_) {
      try {
        fs.unlinkSync(p);
      } catch (_) {}
    }
  }
}

/**
 * Pick up any terminals other windows routed to this one and open + grid them.
 * Serialized (processingInbox) so two drains never re-tile the layout at once.
 */
async function pollInbox() {
  if (!WIN_ID || processingInbox) return;
  processingInbox = true;
  try {
    const dir = os.tmpdir();
    let files;
    try {
      files = fs.readdirSync(dir);
    } catch (_) {
      return;
    }
    const mine = files
      .filter((f) => f.startsWith(messagePrefixFor(WIN_ID)) && f.endsWith(".json"))
      .sort();
    for (const f of mine) {
      const p = path.join(dir, f);
      let payload = null;
      try {
        payload = JSON.parse(fs.readFileSync(p, "utf8"));
      } catch (_) {}
      try {
        fs.unlinkSync(p);
      } catch (_) {}
      if (payload && Array.isArray(payload.specs) && payload.specs.length) {
        await spawnTerminals(payload.specs, Array.from(owned));
      }
    }
    if (mine.length) reapOrphanMessages();
  } finally {
    processingInbox = false;
  }
}

/**
 * This window is full, so hand the new terminal to another window: the one we
 * just opened but that's still booting (pendingOverflow), else the newest live
 * window on this project that still has room, else a brand-new window we open
 * and address by a known id (so subsequent adds can be queued to it too).
 */
async function routeOverflow(folder, threshold, command) {
  const now = Date.now();
  const spec = { cwd: folder || undefined, command };
  const live = readLiveWindows().filter(
    (w) => w.winId !== WIN_ID && sameFolder(w.folder, folder)
  );

  // Retire the pending record once its real heartbeat shows up or it goes stale.
  if (pendingOverflow) {
    const up = live.some((w) => w.winId === pendingOverflow.winId);
    if (
      up ||
      now - pendingOverflow.since > PENDING_TTL_MS ||
      !sameFolder(pendingOverflow.folder, folder)
    ) {
      pendingOverflow = null;
    }
  }

  // Prefer the window we just opened while it's still coming up.
  if (pendingOverflow && pendingOverflow.queued < threshold) {
    sendToWindow(pendingOverflow.winId, [spec]);
    pendingOverflow.queued++;
    return;
  }

  // Else the newest live window that still has room.
  const withRoom = live
    .filter((w) => w.count < (w.threshold || threshold))
    .sort((a, b) => (b.order || 0) - (a.order || 0));
  if (withRoom.length) {
    sendToWindow(withRoom[0].winId, [spec]);
    return;
  }

  // Else open a fresh window, addressed by a known id so we can queue to it.
  const newId = `${WIN_ID}-of-${now}`;
  writeSpill([spec], folder, newId);
  pendingOverflow = { winId: newId, folder, queued: 1, since: now };
  vscode.window.showInformationMessage(
    "This window is full — opening the extra terminal in a new window."
  );
  await openOverflowWindow(folder);
}

function activate(context) {
  // This window's identity for cross-window overflow routing. May be reassigned
  // by consumeSpill if we were opened to receive another window's overflow.
  WIN_ID = `${process.pid}-${Date.now()}`;
  WIN_ORDER = Date.now();

  // Timing diagnostics sink; log() only writes when claudeTerminals.diagnostics is on.
  outputChannel = vscode.window.createOutputChannel("Agent Grid");
  context.subscriptions.push(outputChannel);

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "claudeTerminals.openPreset",
      pickAndOpenPreset
    ),
    vscode.commands.registerCommand("claudeTerminals.closeAll", closeAll),
    vscode.commands.registerCommand("claudeTerminals.addTerminal", addTerminal),
    vscode.commands.registerCommand("claudeTerminals.quickLaunch", quickLaunch),
    vscode.commands.registerCommand("claudeTerminals.rearrange", rearrangeGrid),
    vscode.commands.registerCommand(
      "claudeTerminals.rearrangeAll",
      rearrangeAllEditors
    ),
    vscode.commands.registerCommand(
      "claudeTerminals.toggleTileTerminal",
      toggleTileTerminal
    ),
    vscode.window.registerWebviewViewProvider(
      "claudeTerminals.presetsView",
      new PresetsViewProvider(context)
    ),
    vscode.window.onDidCloseTerminal((t) => {
      const wasOwned = owned.delete(t);
      lastNotified.delete(t);
      clearHeldAlert(t);
      // A reader agent's terminal exited (killed in the panel, shell closed):
      // its tile stays open and readable, marked as ended. Not during teardown —
      // the terminal is only going away with the window and comes back on reload.
      const tile = deactivating ? null : tileForTerminal(t);
      if (tile) tile.markEnded(exitNotice(t));
      // Don't rewrite persisted state during shutdown: VS Code fires close
      // events for restorable terminals as the host tears down, which would
      // otherwise clobber our saved names/pids with an empty list and break
      // "Close all" on the next launch.
      if (!deactivating) {
        persistOwnedNames();
        writeHeartbeat();
        // Re-tile what's left so the grid closes the gap the terminal left
        // behind. Debounced, and skipped while closeAll disposes the whole set.
        // Fire when the closed terminal was ours — either a live-owned handle,
        // or (after a reload, when `owned` is stale) one that still carries our
        // name — as long as a grid of ours actually remains in the editor area.
        if (wasOwned || (looksLikeOurs(t) && editorTerminalTabCount() >= 2)) {
          scheduleAutoRegrid();
        }
      }
    }),
    // Adopt terminals that VS Code restores slightly after startup.
    vscode.window.onDidOpenTerminal((t) => {
      // Adoption first (it knows our own launches); then the name signal.
      tryAdopt(t)
        .then(() => detectFromName(t))
        .catch((err) => console.error("Agent Grid: agent detection failed", err));
      // A restored reader tile may be waiting for exactly this terminal.
      if (pendingTileLinks.size) linkPendingTiles();
    }),
    // When this window comes to the foreground after a finish notification,
    // reveal the terminal that finished — this is the "take me to it" step the
    // OS can't do. Guarded so a stale finish, or a terminal we no longer own
    // (closed, or belongs to another window), never hijacks an unrelated focus.
    vscode.window.onDidChangeWindowState((state) => {
      if (!state.focused || !pendingReveal) return;
      const { terminal, at } = pendingReveal;
      pendingReveal = null;
      if (Date.now() - at > REVEAL_TTL_MS) return;
      if (!owned.has(terminal)) return;
      revealAgent(terminal, false);
    })
  );

  // Sidebar "Running" view: each agent's task line + status.
  runningView.attach(context);

  // Shell integration (when the host has it) sees an agent CLI start or quit in
  // any terminal — e.g. `claude --resume` typed into a restored "zsh" tab. A
  // start detects the terminal as an agent (see detectAgent); its end marks it
  // exited.
  const agentExecKind = (e) => {
    try {
      const line = e && e.execution && e.execution.commandLine;
      return agentCommandKind(line && typeof line.value === "string" ? line.value : "");
    } catch (_) {
      return null;
    }
  };
  if (typeof vscode.window.onDidStartTerminalShellExecution === "function") {
    context.subscriptions.push(
      vscode.window.onDidStartTerminalShellExecution((e) => {
        const kind = agentExecKind(e);
        if (!kind || !e.terminal) return;
        const cwd = e.execution && e.execution.cwd;
        if (!detectAgent(e.terminal, kind, `shell execution "${e.execution.commandLine.value}"`, cwd)) return;
        if (e.execution && typeof e.execution === "object") agentExecutions.add(e.execution);
        if (agentStatuses.get(e.terminal) === "exited") setRunningStatus(e.terminal, "idle");
      })
    );
    if (typeof vscode.window.onDidEndTerminalShellExecution === "function") {
      context.subscriptions.push(
        vscode.window.onDidEndTerminalShellExecution((e) => {
          if (!e || !owned.has(e.terminal)) return;
          const ours = e.execution && typeof e.execution === "object" && agentExecutions.has(e.execution);
          if (ours || agentExecKind(e)) setRunningStatus(e.terminal, "exited");
        })
      );
    }
  }

  // Watch terminal output for Claude's finish bell and raise an OS notification.
  // `onDidWriteTerminalData` is a proposed API (terminalDataWriteEvent); guard on
  // its presence so the extension degrades gracefully when it isn't enabled.
  if (typeof vscode.window.onDidWriteTerminalData === "function") {
    context.subscriptions.push(
      vscode.window.onDidWriteTerminalData((e) =>
        handleTerminalData(e.terminal, e.data)
      )
    );
  } else {
    // argv.json lives in the editor's data folder, which forks rename
    // (VS Code ~/.vscode, Insiders ~/.vscode-insiders, Cursor ~/.cursor).
    const argvPath = /cursor/i.test(vscode.env.appName)
      ? "~/.cursor/argv.json"
      : /insiders/i.test(vscode.env.appName)
      ? "~/.vscode-insiders/argv.json"
      : "~/.vscode/argv.json";
    console.warn(
      "Agent Grid: terminalDataWriteEvent proposed API not enabled — " +
        "finish notifications disabled. Add \"local.claude-terminals\" to the " +
        `"enable-proposed-api" array in ${argvPath} and restart.`
    );
  }

  extContext = context;
  // Done / needs-input events from the hooks our agents launch with.
  startAgentEventWatcher(context);
  const rememberedTabModel = context.globalState.get(TAB_MODEL_KEY, null);
  if (typeof rememberedTabModel === "boolean") {
    tabModelSeesTerminals = rememberedTabModel;
  }
  // Reclaim ownership of terminals that survived a window reload, then spot
  // agents running in terminals we never launched (or whose identity a
  // restart wiped), and log what detection saw for each terminal.
  adoptRestoredTerminals()
    .then(() => {
      for (const t of vscode.window.terminals) detectFromName(t);
      return logTerminalDiagnostics("activation");
    })
    .catch((err) => console.error("Agent Grid: agent detection failed", err));

  // Reader tiles come back with the window (the serializer re-links each to its
  // surviving panel terminal). Registered after extContext is set, since the
  // restore reads workspaceState. Guarded: older hosts / forks may lack it.
  if (typeof vscode.window.registerWebviewPanelSerializer === "function") {
    context.subscriptions.push(
      vscode.window.registerWebviewPanelSerializer(
        READER_VIEW_TYPE,
        new ReaderTileSerializer()
      )
    );
  }

  // Advertise this window and listen for terminals other windows route to it,
  // so the + button's overflow can land here and re-tile. Cleared on dispose.
  writeHeartbeat();
  const hbTimer = setInterval(() => {
    writeHeartbeat();
    // Tabs renamed to "claude" / "codex" fire no event we can hear; re-check names.
    for (const t of vscode.window.terminals) detectFromName(t);
    // Same tick picks up other windows' agents for the Running view (no-op
    // unless the view is visible and something changed).
    runningView.tick();
  }, 2000);
  const inboxTimer = setInterval(() => {
    pollInbox().catch((err) =>
      console.error("Agent Grid: pollInbox failed", err)
    );
  }, 1000);
  context.subscriptions.push({
    dispose() {
      clearInterval(hbTimer);
      clearInterval(inboxTimer);
      try {
        if (WIN_ID) fs.unlinkSync(heartbeatPath(WIN_ID));
      } catch (_) {}
    },
  });

  // If this window was opened to receive spillover terminals, pick them up.
  consumeSpill().catch((err) =>
    console.error("Agent Grid: consumeSpill failed", err)
  );
}

function deactivate() {
  deactivating = true;
  // Stop transcript watchers; the tiles themselves are restored by the serializer.
  for (const tile of readerTiles) tile.stopFollower();
}

module.exports = { activate, deactivate };
