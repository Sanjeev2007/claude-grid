# Changelog

All notable changes to the Agent Grid extension are documented here.

## [Unreleased]

### Added

- **Agent Grid notification banners on macOS, with their own icon.** Banners
  used to fall back to `osascript display notification`, which belongs to
  Script Editor, so they showed Script Editor's icon and a click opened Script
  Editor. The extension now ships a tiny helper app,
  `media/notifier/Agent Grid.app` (bundle id `local.agentgrid.notifier`,
  `LSUIElement`, universal arm64/x86_64, ad-hoc signed, ~650 KB). It posts the
  banner through `UNUserNotificationCenter` under the "Agent Grid" name and
  icon, with no banner sound (the extension plays its own). Clicking the banner
  activates the editor (`--activate <bundleId>`), and the existing
  click-to-reveal still focuses the finished terminal.
  - Order on macOS: bundled helper, then `terminal-notifier`, then `osascript`,
    then the in-window message.
  - The helper prints `posted` and then lingers up to 10 minutes to catch the
    click. A new banner terminates the older helper, so at most one is alive.
    A click after it exits relaunches the app, which still activates the editor
    (the target bundle id travels in the notification's userInfo).
  - macOS asks once to allow notifications for "Agent Grid". If they're denied
    (exit code 3), or nothing is posted within 8s, the extension falls back.
  - Rebuild with `scripts/build-notifier.sh` (swiftc, iconutil, codesign).
    Sources are in `native/AgentGridNotifier/` and `native/icon/`.
- **New activity-bar icon.** `media/icon.svg` is now the Agent Grid mark: a
  stack of three terminal windows, with a `>_` prompt in the front one. It was
  picked over a 2×2 tile grid, which looked too much like the built-in
  Extensions icon. The notifier's app icon is the same mark in white on a dark
  rounded square, with the prompt in soft blue.

- **"Running" sidebar view** under Presets: one row per agent terminal, with
  its name, a one-line description of the task it's on, and a status icon
  (spinner = working, bell = needs input, check = done, circle = idle). Click a
  row to show that terminal; the inline × closes it. The title bar toggles
  between **This project** (default; agents whose cwd is in this workspace
  folder, plus a non-clickable "Other windows" group for overflow windows on
  the same folder) and **All projects** (every window of this editor app,
  grouped by the folder each agent runs in). The choice is saved per workspace.
  - It's a native TreeView, so it follows the editor theme with no CSS.
  - The task line is the terminal title the agent sets (OSC 0/2). Claude Code
    titles it with a short task summary behind a status glyph. Leading glyphs
    are stripped, and generic titles (`Claude Code`, `codex`, shell names,
    `user@host: ~/dir`, paths) are ignored. Partial escape sequences are
    buffered across output chunks (`src/terminalTitle.js`).
  - Status comes from the same done / needs-input events that drive sounds
    and banners. A braille spinner in Claude's title, or a new task title,
    flips a finished agent back to working.
  - Other windows' agents come from the existing 2s heartbeat files, which
    now carry `agents: [{name, cwd, task, status}]`. There's no new timer: the
    view re-checks on the heartbeat tick, only while visible, and repaints
    only when rows changed. VS Code and Cursor keep separate heartbeat
    namespaces, so "All projects" means all windows of the same app.

- **Sounds and accurate "done" / "needs your input" notifications.** Agents
  the grid launches now report their own events through launch-time hooks.
  This replaces relying on the terminal bell, which Claude Code's default
  notification channel doesn't ring in VS Code/Cursor terminals, so banners
  rarely fired.
  - Claude starts with `--settings <tmpdir>/claude-terminals-<app>-hooks.json`
    (merged over the user's own settings; `~/.claude/settings.json` is
    untouched). `Stop` / `StopFailure` mean done, and `Notification` means
    needs input. The idle "waiting for your input" reminder and auth notices
    are ignored.
  - Codex starts with `-c 'notify=[...]'` (done only). The wrapper chains to the
    user's own `notify` program from `~/.codex/config.toml`, and Codex is
    skipped if that value can't be parsed safely.
  - Each hook drops a JSON file into `<tmpdir>/claude-terminals-<app>-events/`,
    keyed by a `CODEX_GRID_AGENT_ID` env var set on the terminal (merged with
    `CLAUDE_ENV_UNSET`). The extension watches the folder (`fs.watch` plus a
    2s poll) and maps each file back to its terminal.
  - Hooks only go on plain `claude …` / `codex …` commands, and not on Windows.
  - The bell remains a fallback. A bell from a hooked terminal waits 1.5s and
    is dropped if a hook event covered it.
  - Banners now say "Claude 3 finished" or "Claude 3 needs your input — <message>".
  - New settings: `claudeTerminals.sound` (`on`/`off`), `soundDone` and
    `soundNeedsInput` (`default`, or a macOS system sound name).
  - The sound plays even when the window is focused, unless that agent's tab is
    the one in front of you. It shares the per-terminal cooldown, now tracked
    separately per event kind.
- **Bundled notification sounds** in `media/sounds/`, synthesized by
  `scripts/generate-sounds.js` (no dependencies; 16-bit mono 44.1 kHz).
  - `needs-input.wav` is a rising E5 → A5 chime that ends high, like a question.
  - `done.wav` is a soft falling A4 → E4 pair.
  - Both are about 0.42s long, peak at -14 dBFS, and use sine tones with a
    -18 dB 2nd harmonic and a faint bell partial, a 4ms attack, an exponential
    decay, and a fade to zero.
- **Quick Launch hotkey (`claudeTerminals.quickLaunch`).** `ctrl+cmd+n` on
  macOS (`ctrl+shift+alt+n` on Windows/Linux) opens one more terminal running
  whichever agent you last launched (Claude or Codex, remembered in
  globalState as `claudeTerminals.lastAgent`, falling back to the sidebar
  switch). It sends the command immediately instead of waiting on the grid
  layout pass, then re-tiles the grid in the background whenever there are
  two or more agents (independent of `autoRegridOnClose`, which only governs
  closes); a lone agent stays beside your files. Respects the spillover
  threshold; Claude in reader mode goes through the normal add path.
- **Reader mode for Claude agents (`claudeTerminals.view`, default `reader`).**
  Each Claude agent now opens as a readable webview tile in the grid instead of
  a raw TUI terminal: real fonts, markdown headings/lists/tables, user messages
  as bubbles, runs of tool calls folded into one chip ("Notion × 22 · Bash × 1"),
  a Working / Done / Needs you pill, an input box, and a `/` autocomplete fed
  from built-ins, user and project skills/commands, and enabled plugins. Colors
  come from the active VS Code theme. A Reader/Terminal switch sits under the
  Codex/Claude switch in the sidebar; Codex stays terminal-only for now.

  How it works: the real `claude` CLI still runs, in a bottom-panel terminal,
  launched with `--session-id <uuid>` so the tile knows exactly which transcript
  (`~/.claude/projects/<encoded cwd>/<uuid>.jsonl`) to tail. The tile renders
  that log and types into the terminal (bracketed paste, so multi-line messages
  submit once). We deliberately didn't reimplement the CLI on `stream-json`:
  keeping the TUI as the source of truth means slash commands, permission
  prompts and auto mode keep working, and if the log format changes only the
  pretty view breaks. Arrow-key menus (`/model`, `/config`, `/resume`, …) and
  permission prompts reveal the terminal instead of being rebuilt. `/clear`
  starts a new transcript file, which the tile follows. Contract between the
  pieces: `docs/reader-protocol.md`.

  Safety details from review and real-CLI testing: Claude runs as `<cmd>; exit`
  so a quit CLI can't leave a shell that the tile keeps typing into; closing a
  tile asks "Stop agent / Reopen tile" instead of silently killing it; tiles
  carry a unique id so reloads re-link the right terminal; Esc is debounced and
  ignored during permission prompts (Esc there denies, double-Esc opens rewind);
  sent text is stripped of ESC bytes and always bracketed-pasted; inherited
  `CLAUDECODE` / `CLAUDE_CODE_*` env vars are unset because they stop the CLI
  writing a transcript at all. Tests: `node scripts/test-transcript.js`,
  `node scripts/test-slash-commands.js`, `node scripts/preview-reader.js`
  (browser preview of a tile).

- **Codex-first agent switch.** Presets and Add Terminal now launch Codex by
  default. The sidebar has a persistent Codex/Claude switch, with separate
  configurable commands for each CLI; explicit commands in custom presets are
  still honored. The README now includes real six-terminal screenshots for both
  the default Codex mode and optional Claude mode.

- **Cursor support.** Installing into Cursor works the same as VS Code, just
  under Cursor's data folder: symlink into `~/.cursor/extensions` and enable the
  `terminalDataWriteEvent` proposal in `~/.cursor/argv.json`. Cursor 3.16
  (VS Code 1.128 base) ships that proposal, so finish notifications work there
  too. README documents both paths, and the "proposed API not enabled" console
  warning now names the right `argv.json` for the running editor (VS Code,
  Insiders, or Cursor) instead of always saying `~/.vscode/argv.json`.

### Changed

- **Quick turns no longer alert.** Sounds and banners now only fire for turns
  that have run at least `claudeTerminals.notifyMinSeconds` (new, default `60`;
  `0` = always). The Running view and reader status still update right away.
  - A "needs input" inside the first minute is held, not dropped: it alerts at
    the one-minute mark if the agent is still waiting.
  - Turn start comes from a new Claude `UserPromptSubmit` hook (timestamp only,
    no prompt text on disk), Codex's `turn-id` (a UUIDv7, which embeds its start
    time), or else the title spinner. If none is known, it alerts.
  - Logic in `src/turnTimer.js`, tests in `scripts/test-turn-timer.js`.
- **Renamed to Agent Grid** (was Codex Grid, and Claude Grid before that):
  display name, command titles and category, activity-bar title, settings
  section, output channel, notification title, log prefixes and README.
  Ids are unchanged — package `claude-terminals`, command/view ids and
  `claudeTerminals.*` settings — so settings, keybindings and state carry over.
- **The Presets sidebar follows the editor theme.** Its hardcoded black
  palette is replaced with the theme's own tokens: sidebar background and
  foreground, button and secondary-button colors, list hover and selection,
  focus border, and description text. It now matches grey, black and light
  themes, and uses the editor's UI font.
- **The Presets view fills its slice of the sidebar.** The Running view sits
  below it, so there's no dead space between the two.
  - The Codex/Claude switch and "+ Add" are slimmer, at the top.
  - Presets are a vertical stack, one per row, each with a mini grid thumbnail
    and its name.
  - The rows share the remaining height: about 28px when the view is short
    (the list scrolls only below about 255px) and up to 80px when it's tall.
    The thumbnail scales with the row.
  - The footer is pinned to the bottom as one row of small buttons (Regrid,
    Grid all, Close all, Edit). Their tooltips give the full names.
  - The duplicate "Presets" heading inside the view is gone.
  - In `package.json`, `initialSize` is 2 for Presets and 3 for Running. This
    only applies until you resize the views.
- **Presets max out at 6 terminals.** The default presets are now 2–6 Agents.
  Any preset with more than 6 terminals, whether old defaults or your own
  `count` / `terminals`, is hidden from the sidebar and the
  "Open Preset…" quick pick (`MAX_PRESET_TERMINALS`, `listedPresets()`). The
  sidebar keeps each preset's index in the full setting, so clicks still open
  the right one. "+" and Quick Launch stay unlimited, and the spillover logic
  is unchanged.
- **Reader mode hidden and disabled — agents always open as terminals.** It
  didn't work reliably, so `readerModeActive()` now returns `false` and
  `selectedView()` always reports `terminal`. The sidebar Reader/Terminal
  switch, the `claudeTerminals.view` setting, and the "Show Terminal for This
  Tile" command/menu contributions are gone; any saved `view` value is ignored.
  The reader code (`ReaderTile`, `media/reader/`, `src/transcript.js`,
  `src/slashCommands.js`) stays in the tree dormant, and the webview serializer
  plus `onWebviewPanel:claudeTerminals.reader` activation stay so tiles left
  over from an earlier session still restore instead of showing empty tabs.

### Fixed

- **Presets split the editor into columns but left every tile tabbed in
  group 1 (Cursor 3.27, and VS Code too).** The layout pass called
  `workbench.action.moveActiveEditor`, which doesn't exist: the command id is
  the bare `moveActiveEditor` (confirmed in Cursor's workbench bundle and VS
  Code's `editorCommands.ts`). Every move rejected with "command not found",
  `placeTiles`/`placeTabs` fell into their catch and only imposed the empty
  grid. The fallback only went to `console.error`, so the Output log showed
  nothing. Moves now use `moveActiveEditor` `{ to: "position", by: "group",
  value: k }` (1-based, grid order), and a failure is logged.
- **A 2-agent preset cut 3 columns when a foreign terminal was open.** The
  tab-model fallback in `layoutAgents` counted every terminal editor as one of
  our tiles, so the user's own `claude` terminal (tab titled after its version,
  e.g. "2.1.312") outvoted the 2 live handles. That sent the layout down the
  stale-after-reload path and gave it a cell. Only tabs that are recognisably
  ours count now (`isOwnTileTab`: reader tiles, or terminal tabs named like a
  live owned terminal, a persisted name, or "Claude N"/"Codex N"). Foreign
  terminals sit behind tile 1 like any other foreign editor.
- **Quick Launch in an empty window left an empty group on the left.** It
  always created the terminal at `ViewColumn.Beside`. `quickLaunchColumn` now
  fills the active group when it (or the whole area) is empty, fills any other
  empty group, joins the agents' area when agent tiles are already open (and
  the re-tile grids it), and only goes Beside when the user has nothing but
  their own editors open.
- **Layout diagnostics.** With `claudeTerminals.diagnostics` on, each layout
  step (before, after `joinAllGroups`, after `setEditorLayout`, after each
  move, after the pass) logs a `tabGroups` snapshot to Output → "Agent Grid",
  e.g. `>1[T:Claude 1, *T:Claude 2] 2[] 3[]` (`>` active group, `*` active tab,
  `T` terminal, `R` reader tile). So do the Quick Launch target column and a
  tile-tab wait that timed out. `scripts/test-layout.js` is a mocked-vscode
  smoke test of the layout pass and Quick Launch placement.
- **Restored or hand-started agents now show in Running.** After a Cursor
  restart a tab comes back as "zsh" with a new shell, and older launches carry
  no agent id, so adoption missed them; an agent typed by hand (`claude
  --resume`) was never listed at all. Any terminal is now detected as an agent
  by one of: shell integration reporting a `claude` / `codex` command line
  (paths, arguments and leading `VAR=value` / `env` / `command` / `exec`
  prefixes allowed), a Claude Code OSC title (leading ✳ or braille spinner, or
  exactly "Claude Code"), or a tab named `claude` / `codex` (checked at
  activation, on open, and every heartbeat). A detected terminal joins the
  owned set (Running view, Regrid, Close all) only when its cwd (shell
  integration's, else the creation cwd, else assumed to be the workspace
  folder) is inside this window's folder. It's labelled "Claude (resumed) N" /
  "Codex (resumed) N" while its tab shows a shell or CLI name, and the
  command's end marks it "Agent exited". Bells and banners still only fire for
  owned terminals. Shell names like "zsh" are no longer persisted as owned
  names (they made every "zsh" tab adoptable after a reload; pids still are).
  With `claudeTerminals.diagnostics` on, activation and each detection log one
  line per terminal (name, creation name, env id, pid, shell integration and
  its cwd, last OSC title, owned, and why it is or isn't listed) to Output →
  Agent Grid.
- **After a Cursor restart, agent terminals came back as "zsh" tabs the
  extension no longer knew.** The Running view said "No agents running" and
  Rearrange / Close all skipped them: `tryAdopt` matched only persisted names,
  the `Codex N` / `Claude N` pattern or persisted pids, and a restart renames
  the tab and revives the pty with a new process. It now also adopts any
  terminal whose `creationOptions.env` carries our `CODEX_GRID_AGENT_ID`
  (both the activation sweep and late `onDidOpenTerminal` restores go through
  it) and re-registers the id so hook events route to it again. Launches now
  also store the tab name in `CODEX_GRID_AGENT_NAME`, so the Running row keeps
  showing "Claude 3" when the tab reads "zsh". A terminal whose agent is gone
  (the tab is a shell name on restore, its latest OSC title is a shell /
  prompt title, or shell integration saw the `claude` / `codex` command end)
  shows **Agent exited** (`circle-slash`) instead of "Idle"; any agent title,
  hook event or a relaunch flips it back. `isShellTitle` lives in
  `src/terminalTitle.js`.
- **Rearrange flickered: "super fast continuous switching between the windows".**
  Every layout primitive was a heuristic convergence loop driven by focus
  navigation — `focusGroup` walked focus across tiles on every call, and
  `closeEmptyGroups`, `distributeOneTabPerGroup`, the spawn fold loop and the
  5-pass `applyGridReconcile` each called it repeatedly. Rearrange also
  revealed every agent first and counted foreign groups (files, Cursor chats)
  as grid cells, and nothing stopped Rearrange, the spawn layout, the
  close-regrid and inbox spawns from running at once and fighting. All of it is
  replaced by one deterministic pass, `layoutAgents`: `joinAllGroups` →
  `setEditorLayout(N)` (N = our tiles only) → for tiles 2..N reveal in group 1
  and `moveActiveEditor` `{ to: "position", by: "group", value: k }` → one
  focus restore. A 6-tile Rearrange is now 7 workbench commands + 7 reveals,
  no loops; foreign tabs sit behind tile 1. One measurement afterwards moves
  only a tile that isn't in its cell, once. All layout entry points share a
  coalescing lock (`withLayoutLock`): overlapping requests run the latest one
  once. Spawn creates every tile in the active group and lays out once (no
  per-terminal `newGroupRight` + settle sleeps). After a reload with stale
  handles, and for "Grid all tabs", the same pass runs off the tab model
  (`openEditorAtIndex` + move). If `joinAllGroups`/`moveActiveEditor` throw,
  it falls back to a single `setEditorLayout`. (As first shipped this called
  the non-existent `workbench.action.moveActiveEditor`; see the fix above.)
- **`claude` was typed into new terminals ~10 seconds after they opened.**
  spawnTerminals created every terminal, then ran all grid layout (tab-model
  probe, empty-group reaping, folding foreign tabs, up to 5 reconcile passes),
  and only then sent the commands, 800ms apart. On a 6-tile grid that was
  several seconds of layout plus 4s of stagger; and if any layout command
  rejected, the commands were never sent at all. Now each terminal's command
  goes out as soon as the terminal exists, alongside layout instead of after it,
  and a layout failure is logged rather than stopping launch. Dispatch waits up
  to 2s for shell integration and uses `executeCommand` when it's there (so the
  text isn't typed into a half-started shell), otherwise `sendText`, and sends
  exactly once. The auth-race stagger now only applies to `claude`, only from the
  second terminal, and defaults to 300ms (`launchStaggerMs`, was 800).
  New opt-in `claudeTerminals.diagnostics` logs launch timing to a "Codex Grid"
  output channel. Sidebar Open/Rearrange clicks no longer leave unhandled
  rejections.
- **Opening a second preset as "brand-new" duplicated names** ("Claude 1" twice).
  Unnamed preset terminals are now numbered after the agents already open.

- **Cursor: opening any preset tore its own grid down and closed the window.**
  Terminals appeared, focus ping-ponged between them, `claude` never started,
  and the window vanished (the app stayed running, so it read as "Cursor
  crashed").

  Root cause: Cursor doesn't surface terminal *editors* through the
  `window.tabGroups` API — the group holding a terminal reports zero tabs.
  Every layout primitive here reads that model, so `closeEmptyGroups()` saw a
  grid of "empty" groups and reaped the ones holding the terminals (the visible
  focus dance is its focus-then-close loop), the staggered `sendText` then had
  no terminals left to type into, and the emptied editor area took the window
  with it.

  Fix: probe the host once, with terminals known to be in the editor area
  (`probeTabModel`). If the tab model can't see them, skip every tab-driven
  step — empty-group reaping, non-terminal folding, one-tab-per-group
  distribution, grid reconcile passes — and tile with a single
  `vscode.setEditorLayout`, which needs no tab model. `regridAfterClose` falls
  back to its own `owned` tally there. The verdict is cached in `globalState`
  (re-probed each session, so a fork that gains terminal tabs isn't stuck with
  a stale verdict) and logged once to the extension host console. Also route
  the last raw `instanceof vscode.TabInputTerminal` checks through a helper —
  the type is missing on some forks, where `instanceof undefined` throws.

- **VS Code and Cursor stole each other's terminals.** All cross-window
  handoff files (spill, heartbeats, routing messages) had fixed names in a
  shared `tmpdir`, so with both editors open a Cursor preset's overflow specs
  could be claimed by a VS Code window, and a `+` press routed into the other
  app — terminals landing in the wrong editor with focus jumping out from under
  you. The filenames are now namespaced per editor app (`vscode.env.appName`).

- **Overflow window flashed open then closed, creating no extra terminals.**
  Opening a preset for more than the spillover threshold (default 6), or pressing
  the sidebar + past the threshold, opened a second window that immediately
  disappeared and spawned nothing.

  Root cause: the overflow window was opened *blank* and then re-opened the
  originating project folder into itself via `openFolder(..., forceReuseWindow)`.
  But that folder is already open in the originating window, and VS Code
  de-duplicates open folders — so instead of loading the folder into the blank
  window, it focused the existing window and absorbed (closed) the blank one. The
  spill file was never consumed, so no terminals were created.

  Fix: open the overflow window with `workbench.action.duplicateWorkspaceInNewWindow`
  (the one command that opens the current folder in a genuinely separate window
  without de-duplicating), and drop the self-absorbing `openFolder` reload from
  `consumeSpill` — the window now just claims the spill and spawns its terminals.
  Falls back to a blank window (terminals still use the pre-resolved absolute
  cwds) when no folder is open or the command is unavailable.

- **Broken terminal grid: empty first tile + two terminals merged into one
  tile.** Opening a preset (e.g. "4 Claudes") could produce a grid with an empty
  leading tile and the last two terminals tabbed together in a single tile.

  Root cause: `spawnTerminals` tiled the editor area with a *fixed* group count
  of only the terminals it created (`gridCount = reused + created`), but
  `vscode.setEditorLayout` reshapes the **entire editor area**. When a phantom
  **empty** editor group was present — commonly left behind by a closed terminal
  or a collapsed split, and invisible to the old `areaEmpty` check because it
  counts *tabs* not *groups* — there were more real groups than the layout
  defined. VS Code resolved the mismatch by keeping the stray group as a blank
  tile and collapsing two real terminals together.

  Fix:
  - New `closeEmptyGroups()` removes phantom empty editor groups before tiling
    (always leaves at least one group).
  - New `distributeOneTabPerGroup()` guarantees one terminal per tile even if a
    layout collapse tabbed two together (extracted from the existing
    `rearrangeAllEditors` bubble-distribute logic).
  - The grid is now sized from the **actual** number of editor groups that
    remain, not a pre-computed tally.
  - Unrelated non-terminal tabs (a code file, a Claude chat) are kept **out** of
    the terminal grid — folded behind a terminal via `vscode.TabInputTerminal`
    detection so they never claim a tile and are never closed. No-op in a
    dedicated terminal window.

- **"Super weird" grid for odd terminal counts (notably 5).** Opening a 5-Claude
  preset produced a broken layout — a tab in the wrong tile, two terminals merged
  into one, or a blank tile — instead of a clean 3-over-2.

  Root cause: terminals are created in a flat left-to-right row and then reshaped
  into the target grid by `setEditorLayout`. For counts that don't fill a
  rectangle (5 → 3/2, 7 → 3/2/2, …) that target tree is **asymmetric**, and a
  single reshape pass maps the flat groups onto it unreliably — VS Code drops a
  tab into the wrong tile, tabs two together, or leaves a blank. Even counts
  (4 → 2/2, 6 → 3/3) have symmetric rows and were unaffected.

  Fix:
  - New `applyGridReconcile(intended)` replaces the one-shot
    setLayout → distribute → setLayout in every tiling path. It loops up to 5×
    {`setEditorLayout` → `distributeOneTabPerGroup` → `closeEmptyGroups`} and
    exits the instant the editor area is exactly `intended` groups with one tab
    each — so a grid that lands cleanly on the first pass costs no extra work.
  - All four tiling sites now call it: `spawnTerminals`, `regridAfterClose`,
    `rearrangeGrid`, and `rearrangeAllEditors` (the last three previously each had
    their own ad-hoc, non-looping tiling).
  - `buildGridLayout` now emits an explicit `size: 1` on every row and every tile
    so the split is deterministic — even row heights and even tile widths within
    each row. (The short bottom row's tiles are still wider than the top's; that's
    inherent to a 3/2 and not a bug.)

### Changed

- Extracted `sortedGroups()` and `focusGroup()` to module scope so
  `spawnTerminals` and `rearrangeAllEditors` share one implementation.

### Changed

- Renamed the extension's display name from **Claude Terminals** to **Claude
  Grid** (command titles, activity-bar/sidebar title, settings category, OS
  notification title, README). Internal ids are unchanged — the package id stays
  `claude-terminals`, commands stay `claudeTerminals.*`, settings keys stay
  `claudeTerminals.*`, and the proposed-API id stays `local.claude-terminals` —
  so existing `settings.json` presets and `argv.json` enablement keep working.

### Docs

- Added a grid screenshot (`media/screenshots/grid.png`) to the README hero.
- Added a copy-paste "Set it up with Claude Code" prompt to the README that
  automates the symlink install and proposed-API notification wiring.

### Notes

- The reuse prompt ("Keep N open, open M new" vs "Open N brand-new terminals")
  was already correct and is unchanged.
