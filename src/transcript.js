'use strict';
// Follows a live Claude Code session transcript (JSONL) and normalizes it into
// the events described in docs/reader-protocol.md. Plain Node: no vscode, no deps.
//
// Transcript facts this relies on (checked against real files):
// - Folder: <claudeHome>/projects/<cwd with every non [A-Za-z0-9] char -> "-">.
// - Each JSONL line is one entry. Only user / assistant / system entries (and
//   the `continued-in` marker) matter here; attachment, api-request*,
//   file-history-*, mode, cost-state, ai-title, last-prompt, ... are ignored.
// - Each assistant line carries exactly one content block; lines of one API
//   message share message.id. Line uuids are unique, so `${uuid}:${i}` is stable.
// - /clear starts a NEW file with a new session id. Its first lines contain the
//   `<command-name>/clear` entry; nothing links it to the old file.
// - /compact stays in the same file (system compact_boundary + an
//   isCompactSummary user entry).
// - Backgrounding writes `{type:"continued-in", continuedInSessionId}`.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

// ---------------------------------------------------------------- paths

function claudeHome() {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

function encodeProjectDir(cwd) {
  return String(cwd).replace(/[^a-zA-Z0-9]/g, '-');
}

function projectDirFor(cwd) {
  return path.join(claudeHome(), 'projects', encodeProjectDir(cwd));
}

function sessionFilePath(cwd, sessionId) {
  return path.join(projectDirFor(cwd), `${sessionId}.jsonl`);
}

// Candidate project dirs for a cwd: as given, its realpath (macOS /tmp ->
// /private/tmp), and a prefix match for very long paths that Claude truncates.
function candidateProjectDirs(cwd) {
  const out = [projectDirFor(cwd)];
  try {
    const real = fs.realpathSync(cwd);
    if (real !== cwd) out.push(projectDirFor(real));
  } catch (_) { /* cwd may not exist */ }
  const enc = encodeProjectDir(cwd);
  if (enc.length > 200) {
    try {
      const root = path.join(claudeHome(), 'projects');
      for (const name of fs.readdirSync(root)) {
        if (name.startsWith(enc.slice(0, 200))) out.push(path.join(root, name));
      }
    } catch (_) { /* no projects dir yet */ }
  }
  return [...new Set(out)];
}

// ---------------------------------------------------------------- helpers

const ANSI_RE = /\u001b\[[0-9;?]*[ -\/]*[@-~]/g;
const stripAnsi = (s) => String(s || '').replace(ANSI_RE, '');

function oneLine(s, max = 80) {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

function firstLine(s) {
  const lines = String(s || '').split('\n').map((l) => l.trim()).filter(Boolean);
  return lines[0] || '';
}

function tsOf(entry) {
  const t = entry && entry.timestamp ? Date.parse(entry.timestamp) : NaN;
  return Number.isFinite(t) ? t : Date.now();
}

function tag(text, name) {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text);
  return m ? m[1] : null;
}

function baseName(p) {
  return p ? path.basename(String(p)) : '';
}

// ---------------------------------------------------------------- tools

function mcpParts(name) {
  // mcp__<server>__<tool>; server may itself contain "_" (claude_ai_Notion, plugin_design_notion)
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  if (!m) return null;
  let server = m[1];
  server = server.replace(/^claude_ai_/, '').replace(/^plugin_[^_]+_/, '');
  const display = server === server.toLowerCase() ? server.charAt(0).toUpperCase() + server.slice(1) : server;
  const tool = m[2].replace(new RegExp(`^${server.replace(/[^a-zA-Z0-9]/g, '.')}[-_]`, 'i'), '');
  return { display: display.replace(/_/g, ' '), tool };
}

function toolDisplayName(name) {
  const mcp = mcpParts(name || '');
  if (mcp) return mcp.display;
  if (name === 'Task') return 'Agent';
  return name || 'Tool';
}

function urlShort(u) {
  try {
    const x = new URL(u);
    return x.host + (x.pathname === '/' ? '' : x.pathname);
  } catch (_) {
    return String(u || '');
  }
}

function toolSummary(name, input) {
  const i = input && typeof input === 'object' ? input : {};
  const mcp = mcpParts(name || '');
  if (mcp) return oneLine(mcp.tool);
  switch (name) {
    case 'Bash': return oneLine(firstLine(i.command) || i.description);
    case 'Read': case 'Edit': case 'Write': case 'MultiEdit':
      return oneLine(baseName(i.file_path));
    case 'NotebookEdit': case 'NotebookRead':
      return oneLine(baseName(i.notebook_path || i.file_path));
    case 'Glob': case 'Grep': return oneLine(i.pattern);
    case 'Agent': case 'Task': return oneLine(i.description || i.subagent_type);
    case 'WebFetch': return oneLine(urlShort(i.url));
    case 'WebSearch': return oneLine(i.query);
    case 'Skill': return oneLine(i.skill);
    case 'ToolSearch': return oneLine(i.query);
    case 'TodoWrite': return Array.isArray(i.todos) ? `${i.todos.length} todos` : '';
    case 'TaskCreate': return oneLine(i.subject || i.description);
    case 'TaskUpdate': return oneLine([i.taskId && `#${i.taskId}`, i.status].filter(Boolean).join(' '));
    case 'SendMessage': return oneLine(i.summary || i.to || i.recipient);
    case 'AskUserQuestion': {
      const q = Array.isArray(i.questions) && i.questions[0];
      return oneLine((q && (q.question || q.header)) || 'question');
    }
    case 'ExitPlanMode': return 'plan ready';
    case 'Artifact': return oneLine([i.action || 'publish', baseName(i.file_path)].filter(Boolean).join(' '));
    default: {
      for (const v of Object.values(i)) if (typeof v === 'string' && v.trim()) return oneLine(firstLine(v));
      return '';
    }
  }
}

// Tools that, while still running, mean the TUI is waiting on the human.
const ASKING_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);

// ---------------------------------------------------------------- parsing

function newState() {
  return {
    seen: new Set(),         // event ids already emitted
    tools: new Map(),        // toolUseId -> { rawName, status }
    pendingCommand: null,    // command event waiting for its stdout
    inTurn: false,           // model turn in progress (best effort)
    lastTurnEndTs: 0,
    continuedIn: null,       // session id from a continued-in marker
    lineCount: 0,
  };
}

const IGNORED_USER_TAGS = /^\s*<(local-command-caveat|system-reminder|task-notification|user-prompt-submit-hook|bash-stderr)\b/;

function userText(content) {
  if (typeof content === 'string') return { text: content, images: 0, hasToolResult: false };
  if (!Array.isArray(content)) return { text: '', images: 0, hasToolResult: false };
  let text = '';
  let images = 0;
  let hasToolResult = false;
  for (const b of content) {
    if (!b) continue;
    if (b.type === 'text') text += (text ? '\n' : '') + (b.text || '');
    else if (b.type === 'image') images++;
    else if (b.type === 'tool_result') hasToolResult = true;
  }
  return { text, images, hasToolResult };
}

/**
 * Parse complete JSONL lines incrementally.
 * @param {string[]} lines complete lines (no trailing partial line)
 * @param {object} [state] state returned by a previous call
 * @returns {{events: object[], state: object}}
 */
function parseLines(lines, state) {
  state = state || newState();
  const events = [];
  const emit = (ev) => {
    if (state.seen.has(ev.id)) return;
    state.seen.add(ev.id);
    events.push(ev);
  };
  const flushCommand = () => {
    if (state.pendingCommand) {
      emit(state.pendingCommand);
      state.pendingCommand = null;
    }
  };

  for (const raw of lines) {
    state.lineCount++;
    const line = String(raw).trim();
    if (!line) continue;
    let e;
    try { e = JSON.parse(line); } catch (_) { continue; }
    if (!e || typeof e !== 'object') continue;
    if (e.isSidechain) continue;

    if (e.type === 'continued-in' && e.continuedInSessionId) {
      state.continuedIn = e.continuedInSessionId;
      continue;
    }

    if (e.type === 'system') {
      const st = e.subtype;
      if (st === 'local_command') {
        const out = tag(String(e.content || ''), 'local-command-stdout');
        const err = tag(String(e.content || ''), 'local-command-stderr');
        const output = stripAnsi([out, err].filter((x) => x && x.trim()).join('\n')).trim();
        if (state.pendingCommand) {
          if (output) state.pendingCommand.output = output;
          flushCommand();
        } else if (e.commandRun && e.commandRun.command) {
          emit({ id: `${e.uuid}:cmd`, kind: 'command', name: e.commandRun.command, args: e.commandRun.args || '', output, ts: tsOf(e) });
        }
        continue;
      }
      if (st === 'turn_duration' || st === 'stop_hook_summary') {
        state.inTurn = false;
        state.lastTurnEndTs = tsOf(e);
        continue;
      }
      if (st === 'compact_boundary') {
        flushCommand();
        emit({ id: `${e.uuid}:notice`, kind: 'notice', text: 'Conversation compacted', ts: tsOf(e) });
        continue;
      }
      if (st === 'informational' || st === 'scheduled_task_fire' || (st === 'api_error') ) {
        const text = oneLine(stripAnsi(e.content), 300);
        if (text) {
          flushCommand();
          emit({ id: `${e.uuid}:notice`, kind: 'notice', text, ts: tsOf(e) });
        }
        if (st === 'scheduled_task_fire') state.inTurn = true;
        continue;
      }
      continue; // away_summary, hooks, etc.
    }

    if (e.type === 'user' && e.message) {
      if (e.isCompactSummary || e.isVisibleInTranscriptOnly) continue;
      const { text, images, hasToolResult } = userText(e.message.content);

      if (hasToolResult) {
        for (const b of e.message.content) {
          if (!b || b.type !== 'tool_result' || !b.tool_use_id) continue;
          const status = b.is_error === true ? 'error' : 'done';
          const t = state.tools.get(b.tool_use_id);
          if (t) t.status = status;
          emit({ id: `${b.tool_use_id}:result`, kind: 'toolUpdate', toolUseId: b.tool_use_id, status });
        }
        state.inTurn = true;
        continue;
      }

      const trimmed = text.trim();

      // Command output: attach to the pending command.
      const stdout = tag(text, 'local-command-stdout');
      const stderr = tag(text, 'local-command-stderr');
      if (stdout !== null || stderr !== null) {
        const output = stripAnsi([stdout, stderr].filter((x) => x && x.trim()).join('\n')).trim();
        if (state.pendingCommand) {
          if (output) state.pendingCommand.output = output;
          flushCommand();
        } else if (output) {
          emit({ id: `${e.uuid}:notice`, kind: 'notice', text: oneLine(output, 300), ts: tsOf(e) });
        }
        continue;
      }
      // `! cmd` bash mode
      const bashIn = tag(text, 'bash-input');
      if (bashIn !== null) {
        flushCommand();
        state.pendingCommand = { id: `${e.uuid}:cmd`, kind: 'command', name: '!', args: bashIn.trim(), output: '', ts: tsOf(e) };
        continue;
      }
      const bashOut = tag(text, 'bash-stdout');
      if (bashOut !== null) {
        const output = stripAnsi([bashOut, tag(text, 'bash-stderr')].filter((x) => x && x.trim()).join('\n')).trim();
        if (state.pendingCommand) {
          state.pendingCommand.output = output;
          flushCommand();
        }
        continue;
      }
      // Slash command the user typed (local command, or a skill/prompt command).
      const cmdName = tag(text, 'command-name');
      if (cmdName !== null && !e.isMeta) {
        flushCommand();
        const name = cmdName.trim().replace(/^\//, '');
        const args = (tag(text, 'command-args') || '').trim();
        state.pendingCommand = { id: `${e.uuid}:cmd`, kind: 'command', name, args, output: '', ts: tsOf(e) };
        continue;
      }

      if (e.isMeta) {
        // Skill/prompt-command expansion: the model is about to work on it.
        if (state.pendingCommand) { flushCommand(); state.inTurn = true; }
        continue;
      }
      if (/^\[Request interrupted by user/.test(trimmed)) {
        flushCommand();
        state.inTurn = false;
        emit({ id: `${e.uuid}:notice`, kind: 'notice', text: trimmed.includes('tool use') ? 'Interrupted (tool use)' : 'Interrupted', ts: tsOf(e) });
        continue;
      }
      if (IGNORED_USER_TAGS.test(text)) continue;
      const origin = e.origin && e.origin.kind;
      if (origin && origin !== 'human') continue;
      if (e.promptSource === 'system') continue;
      if (!trimmed && !images) continue;

      flushCommand();
      let shown = trimmed;
      if (images && !/\[Image/.test(shown)) shown = (shown + ' ' + Array(images).fill('[image]').join(' ')).trim();
      state.inTurn = true;
      emit({ id: `${e.uuid}:user`, kind: 'user', text: shown, ts: tsOf(e) });
      continue;
    }

    if (e.type === 'assistant' && e.message) {
      flushCommand();
      const content = Array.isArray(e.message.content) ? e.message.content
        : typeof e.message.content === 'string' ? [{ type: 'text', text: e.message.content }] : [];
      if (e.isApiErrorMessage || e.error) {
        const t = content.map((b) => (b && b.type === 'text' ? b.text : '')).join(' ');
        state.inTurn = false;
        emit({ id: `${e.uuid}:notice`, kind: 'notice', text: oneLine(stripAnsi(t) || 'API error', 300), ts: tsOf(e) });
        continue;
      }
      state.inTurn = true;
      content.forEach((b, i) => {
        if (!b) return;
        const id = `${e.uuid || e.message.id}:${i}`;
        if (b.type === 'text') {
          const text = String(b.text || '');
          if (!text.trim() || text.trim() === '(no content)') return;
          emit({ id, kind: 'assistant', text, ts: tsOf(e) });
        } else if (b.type === 'tool_use' && b.id) {
          if (state.tools.has(b.id)) return; // same tool_use re-logged
          state.tools.set(b.id, { rawName: b.name, status: 'running' });
          emit({ id: `${b.id}:use`, kind: 'tool', toolUseId: b.id, name: toolDisplayName(b.name), summary: toolSummary(b.name, b.input), status: 'running', ts: tsOf(e) });
        }
        // thinking / redacted_thinking dropped
      });
      const sr = e.message.stop_reason;
      if (sr === 'end_turn' || sr === 'stop_sequence' || sr === 'max_tokens') {
        state.inTurn = false;
        state.lastTurnEndTs = tsOf(e);
      }
      continue;
    }
  }
  return { events, state };
}

/** Emit a command still waiting for output (call after the file goes quiet). */
function flushPending(state) {
  if (!state || !state.pendingCommand) return [];
  const ev = state.pendingCommand;
  state.pendingCommand = null;
  if (state.seen.has(ev.id)) return [];
  state.seen.add(ev.id);
  return [ev];
}

/**
 * Best-effort status from events (plus parse state when available).
 * @returns {"starting"|"working"|"done"|"needs-input"}
 */
function deriveStatus(events, state) {
  if (!events || events.length === 0) return state && state.inTurn ? 'working' : 'starting';
  const finished = new Map();
  for (const ev of events) if (ev.kind === 'toolUpdate') finished.set(ev.toolUseId, ev.status);
  const running = [];
  let last = null;
  for (const ev of events) {
    if (ev.kind === 'tool' && !finished.has(ev.toolUseId)) running.push(ev);
    if (ev.kind !== 'toolUpdate') last = ev;
  }
  if (running.length) {
    const asking = running.some((t) => {
      const raw = state && state.tools.get(t.toolUseId);
      return ASKING_TOOLS.has(raw ? raw.rawName : t.name);
    });
    return asking ? 'needs-input' : 'working';
  }
  if (state) return state.inTurn ? 'working' : 'done';
  if (!last) return 'done';
  if (last.kind === 'user') return 'working';
  const lastEv = events[events.length - 1];
  if (lastEv.kind === 'toolUpdate') return 'working'; // model will respond to the result
  return 'done';
}

// ---------------------------------------------------------------- following

const claimed = new Set(); // absolute file paths owned by a live follower
const retired = new Set(); // files a follower switched away from; never re-adopted
const followersByDir = new Map(); // dir -> Set<TranscriptFollower>

const CLEAR_RE = /<command-name>\/clear<\/command-name>/;
const CHUNK_LINES = 2000;               // yield to the event loop between chunks
const MAX_FULL_BYTES = 20 * 1024 * 1024; // bigger transcripts start near the end
const TAIL_BYTES = 5 * 1024 * 1024;
const AUTO_OWN_QUIET_BEFORE_MS = 5000;   // own file must have been written <=5s before the new file's birth
const AUTO_OWN_QUIET_AFTER_MS = 3000;    // ...and not keep being written after it
const AUTO_CLEAR_WITHIN_MS = 3000;       // /clear entry within 3s of the new file's birth
const AUTO_MIN_AGE_MS = 1200;            // wait a moment so a still-active own file disqualifies

function readHead(file, bytes = 64 * 1024) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(bytes);
    const n = fs.readSync(fd, buf, 0, bytes, 0);
    return buf.slice(0, n).toString('utf8');
  } catch (_) {
    return '';
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch (_) { /* ignore */ }
  }
}

function createdMs(st) {
  return st.birthtimeMs && st.birthtimeMs > 0 ? st.birthtimeMs : st.ctimeMs;
}

// Timestamp of a /clear command among the first entries of a file, or null.
function clearEntryTs(head) {
  const lines = head.split('\n').slice(0, 40);
  for (const l of lines) {
    if (!CLEAR_RE.test(l)) continue;
    try {
      const e = JSON.parse(l);
      return e.timestamp ? Date.parse(e.timestamp) : null;
    } catch (_) {
      return null; // partial line
    }
  }
  return null;
}

const validSessionId = (id) => typeof id === 'string' && id.length > 0 && id !== 'undefined' && id !== 'null' && !/[\\/]/.test(id);

class TranscriptFollower extends EventEmitter {
  /**
   * @param {{cwd: string, sessionId?: string|null, discoverSince?: number, pollMs?: number,
   *          autoFollowClear?: boolean, quietFlushMs?: number}} opts
   * With sessionId null/undefined, adopts the newest unclaimed .jsonl in the project dir
   * whose mtime >= discoverSince (default: start time), e.g. for `claude -c` / `--resume`.
   */
  constructor({ cwd, sessionId = null, discoverSince, pollMs = 500, autoFollowClear = true, quietFlushMs = 1200 }) {
    super();
    this.cwd = cwd;
    this.sessionId = validSessionId(sessionId) ? sessionId : null;
    this.pollMs = pollMs;
    this.autoFollowClear = autoFollowClear;
    this.quietFlushMs = quietFlushMs;
    this.dir = null;
    this.file = null;
    this._discoverSince = this.sessionId ? null : (Number.isFinite(discoverSince) ? discoverSince : null);
    this._discovering = !this.sessionId;
    this._log = [];
    this._resetTail();
    this._status = null;
    this._timer = null;
    this._immediate = null;
    this._watcher = null;
    this._watchedDir = null;
    this._expectSince = null;
    this._expectUntil = 0;
    this._startedMs = 0;
    this._lastDataMs = 0;
    this._rejected = new Set();
    this._known = new Map();   // file name -> { created, mtimeMs }
    this._dirMtime = -1;
    this._dirty = new Set();   // names fs.watch reported since the last scan
    this._tick = 0;
    this._running = false;
    this._silent = false;
    this._busy = false;
    this._again = false;
    this._gen = 0;             // bumps on switch/stop so stale async chunks are dropped
  }

  _resetTail() {
    this._offset = 0;
    this._rest = Buffer.alloc(0);
    this._state = newState();
  }

  allEvents() { return this._log.slice(); }
  status() { return this._status || 'starting'; }

  start() {
    if (this._running) return;
    this._running = true;
    this._startedMs = Date.now();
    if (this._discovering && this._discoverSince == null) this._discoverSince = this._startedMs;
    this._resolveDir();
    if (this.sessionId) this._claim(this.sessionId);
    this._timer = setInterval(() => this._poll(), this.pollMs);
    if (this._timer.unref) this._timer.unref();
    this._poll();
  }

  stop() {
    this._running = false;
    this._gen++;
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
    if (this._immediate) clearImmediate(this._immediate);
    this._immediate = null;
    this._busy = false;
    this._unwatch();
    if (this.file) claimed.delete(this.file);
    if (this.dir && followersByDir.has(this.dir)) {
      followersByDir.get(this.dir).delete(this);
      if (!followersByDir.get(this.dir).size) followersByDir.delete(this.dir);
    }
  }

  /** The user sent /clear (or similar): adopt the next new unclaimed .jsonl created after sinceMs. */
  expectNewSession(sinceMs = Date.now()) {
    this._expectSince = sinceMs;
    this._expectUntil = Date.now() + 120000;
    this._rejected.clear();
    if (this._running) this._scanForNewSession(true);
  }

  // -- internals

  _resolveDir() {
    const dirs = candidateProjectDirs(this.cwd);
    const dir = (this.sessionId && dirs.find((d) => fs.existsSync(path.join(d, `${this.sessionId}.jsonl`))))
      || dirs.find((d) => fs.existsSync(d)) || dirs[0];
    if (dir === this.dir) return;
    if (this.dir && followersByDir.has(this.dir)) followersByDir.get(this.dir).delete(this);
    this.dir = dir;
    this._known.clear();
    this._dirMtime = -1;
    if (!followersByDir.has(dir)) followersByDir.set(dir, new Set());
    followersByDir.get(dir).add(this);
    if (this.file) {
      claimed.delete(this.file);
      this.file = null;
      this._claim(this.sessionId);
    }
  }

  _claim(sessionId) {
    if (!validSessionId(sessionId)) return;
    if (this.file) claimed.delete(this.file);
    this.sessionId = sessionId;
    this.file = path.join(this.dir, `${sessionId}.jsonl`);
    claimed.add(this.file);
  }

  _watch() {
    if (this._watchedDir === this.dir) return;
    this._unwatch();
    if (!fs.existsSync(this.dir)) return; // poll retries
    try {
      this._watcher = fs.watch(this.dir, { persistent: false }, (_ev, name) => {
        if (!this._running) return;
        const n = name ? String(name) : '';
        if (this.file && (!n || n === path.basename(this.file))) { this._readNew(); return; }
        if (n) this._dirty.add(n);
        if (this._discovering || this._expectSince != null || this.autoFollowClear) this._scanForNewSession(true);
      });
      this._watcher.on('error', () => this._unwatch());
      this._watchedDir = this.dir;
    } catch (_) {
      this._watcher = null;
    }
  }

  _unwatch() {
    if (this._watcher) try { this._watcher.close(); } catch (_) { /* ignore */ }
    this._watcher = null;
    this._watchedDir = null;
  }

  _poll() {
    if (!this._running) return;
    this._tick++;
    if (!this.file || !fs.existsSync(this.file)) this._resolveDir();
    this._watch();
    if (this.file) this._readNew();
    if (!this._running) return;
    if (this._discovering || this._expectSince != null || (this.autoFollowClear && this._tick % 4 === 0)) {
      this._scanForNewSession(false);
    }
    if (this._state.pendingCommand && Date.now() - this._lastDataMs > this.quietFlushMs) {
      const evs = flushPending(this._state);
      if (evs.length) this._append(evs);
    }
  }

  // Read new bytes synchronously (cheap), parse in chunks so big backlogs don't block.
  _readNew(done) {
    if (!this.file) { if (done) done(); return; }
    if (this._busy) { this._again = true; return; }
    let st;
    try { st = fs.statSync(this.file); } catch (_) { if (done) done(); return; }
    this._ownMtime = st.mtimeMs;
    if (st.size < this._offset) {
      // truncated or replaced: start over
      this._restartFile(() => { if (done) done(); });
      return;
    }
    if (st.size === this._offset) { if (done) done(); return; }
    const leading = [];
    if (this._offset === 0 && st.size > MAX_FULL_BYTES) {
      const start = st.size - TAIL_BYTES;
      const head = readSlice(this.file, start, 1 << 20);
      const nl = head.indexOf(0x0a);
      this._offset = nl >= 0 ? start + nl + 1 : start;
      this._rest = Buffer.alloc(0);
      const id = 'history-truncated';
      if (!this._state.seen.has(id)) {
        this._state.seen.add(id);
        leading.push({ id, kind: 'notice', text: 'Earlier history not shown', ts: Date.now() });
      }
    }
    const chunk = readSlice(this.file, this._offset, st.size - this._offset);
    if (!chunk) { if (done) done(); return; }
    this._offset += chunk.length;
    const data = Buffer.concat([this._rest, chunk]);
    const lastNl = data.lastIndexOf(0x0a);
    if (lastNl < 0) {
      this._rest = data;
      if (leading.length) this._append(leading);
      if (done) done();
      return;
    }
    this._rest = data.slice(lastNl + 1);
    const lines = data.slice(0, lastNl).toString('utf8').split('\n');
    this._lastDataMs = Date.now();
    if (leading.length) this._append(leading);
    this._busy = true;
    const gen = this._gen;
    let i = 0;
    const step = () => {
      this._immediate = null;
      if (gen !== this._gen) return; // switched or stopped meanwhile
      const slice = lines.slice(i, i + CHUNK_LINES);
      i += CHUNK_LINES;
      const { events } = parseLines(slice, this._state);
      if (events.length) this._append(events);
      if (i < lines.length) { this._immediate = setImmediate(step); return; }
      this._busy = false;
      this._updateStatus();
      if (this._afterParse()) { if (done) done(); return; }
      if (this._again) { this._again = false; this._readNew(done); return; }
      if (done) done();
    };
    if (lines.length > CHUNK_LINES) this._immediate = setImmediate(step);
    else step();
  }

  // continued-in marker: follow the next session. Returns true if it switched.
  _afterParse() {
    const next = this._state.continuedIn;
    if (!next || next === this.sessionId || !validSessionId(next)) return false;
    const nextFile = path.join(this.dir, `${next}.jsonl`);
    if (claimed.has(nextFile)) return false;
    this._switchTo(next);
    return true;
  }

  _append(events) {
    for (const ev of events) this._log.push(ev);
    if (!this._silent) this.emit('events', events);
    this._updateStatus();
  }

  _updateStatus() {
    const s = deriveStatus(this._log, this._state);
    if (s !== this._status) {
      this._status = s;
      this.emit('status', s);
    }
  }

  // Directory scan. Only stats names that are new (or reported dirty by fs.watch);
  // skipped entirely unless the dir mtime changed or a window (expect/discover) is open.
  _scanForNewSession(fromWatch) {
    if (!this._running || !this.dir) return;
    if (this._expectSince != null && Date.now() > this._expectUntil) this._expectSince = null;
    const expecting = this._expectSince != null;
    const discovering = this._discovering;
    if (!expecting && !discovering) {
      if (!this.autoFollowClear || !this.file) return;
      const peers = followersByDir.get(this.dir);
      if (peers && peers.size > 1) return; // ambiguous inside this process
    }
    let dst;
    try { dst = fs.statSync(this.dir); } catch (_) { return; }
    const dirChanged = dst.mtimeMs !== this._dirMtime;
    // young auto-adopt candidates still need re-checking until they age out
    const pendingYoung = [...this._known.values()].some((k) => k.young);
    if (!dirChanged && !expecting && !discovering && !pendingYoung && !this._dirty.size) return;
    this._dirMtime = dst.mtimeMs;
    let names;
    try { names = fs.readdirSync(this.dir); } catch (_) { return; }
    // Discovery must notice appends to old files (resume), so periodically re-stat everything.
    const restatAll = discovering && (!fromWatch && this._tick % 4 === 0 || this._known.size === 0);
    const present = new Set();
    const candidates = [];
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      present.add(name);
      const file = path.join(this.dir, name);
      let info = this._known.get(name);
      if (!info || restatAll || this._dirty.has(name) || info.young) {
        let st;
        try { st = fs.statSync(file); } catch (_) { continue; }
        info = { created: createdMs(st), mtimeMs: st.mtimeMs, young: false };
        this._known.set(name, info);
      }
      if (file === this.file || claimed.has(file) || retired.has(file) || this._rejected.has(file)) continue;
      if (!validSessionId(name.slice(0, -6))) continue;
      if (discovering) {
        if (info.mtimeMs >= this._discoverSince) candidates.push({ file, key: -info.mtimeMs });
        continue;
      }
      if (expecting) {
        if (info.created >= this._expectSince - 1000) candidates.push({ file, key: info.created });
        continue;
      }
      // Auto /clear detection (no hint from the UI): strict, to avoid stealing other runs' files.
      if (info.created < this._startedMs) continue;
      const age = Date.now() - info.created;
      if (age > 10000) { this._rejected.add(file); continue; }
      info.young = true;
      if (age < AUTO_MIN_AGE_MS) continue;
      const clearTs = clearEntryTs(readHead(file));
      if (clearTs == null) continue;
      if (Math.abs(clearTs - info.created) > AUTO_CLEAR_WITHIN_MS) { this._rejected.add(file); continue; }
      const own = this._ownMtime || 0;
      if (!fs.existsSync(this.file) || own < info.created - AUTO_OWN_QUIET_BEFORE_MS || own > info.created + AUTO_OWN_QUIET_AFTER_MS) {
        this._rejected.add(file);
        continue;
      }
      info.young = false;
      candidates.push({ file, key: info.created });
    }
    for (const name of this._known.keys()) if (!present.has(name)) this._known.delete(name);
    for (const info of this._known.values()) {
      if (info.young && Date.now() - info.created > 10000) info.young = false;
    }
    this._dirty.clear();
    if (!candidates.length) return;
    candidates.sort((a, b) => a.key - b.key);
    this._switchTo(path.basename(candidates[0].file, '.jsonl'));
  }

  _restartFile(done) {
    this._gen++;
    if (this._immediate) clearImmediate(this._immediate);
    this._immediate = null;
    this._busy = false;
    this._again = false;
    this._resetTail();
    this._log = [];
    this._status = null;
    this._silent = true;
    this._readNew(() => {
      this._silent = false;
      this.emit('reset', this.allEvents());
      this._updateStatus();
      if (done) done();
    });
  }

  _switchTo(sessionId) {
    this._expectSince = null;
    this._discovering = false;
    if (this.file) retired.add(this.file);
    this._claim(sessionId);
    this.emit('session', sessionId);
    this._restartFile();
  }
}

function readSlice(file, pos, len) {
  if (len <= 0) return null;
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(len);
    let got = 0;
    while (got < len) {
      const n = fs.readSync(fd, buf, got, len - got, pos + got);
      if (n <= 0) break;
      got += n;
    }
    return got === len ? buf : buf.slice(0, got);
  } catch (_) {
    return null;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch (_) { /* ignore */ }
  }
}

module.exports = {
  encodeProjectDir,
  sessionFilePath,
  projectDirFor,
  claudeHome,
  parseLines,
  flushPending,
  deriveStatus,
  toolDisplayName,
  toolSummary,
  TranscriptFollower,
  _claimed: claimed,
};
