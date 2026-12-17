#!/usr/bin/env node
'use strict';
// Tests for src/transcript.js on synthetic fixtures.
//   node scripts/test-transcript.js              run assertions
//   node scripts/test-transcript.js --real FILE  print normalized events of a real transcript

const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

if (process.argv[2] === '--real') {
  const T = require('../src/transcript');
  const file = process.argv[3];
  if (!file) { console.error('usage: --real <path.jsonl>'); process.exit(2); }
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const { events, state } = T.parseLines(lines);
  events.push(...T.flushPending(state));
  const counts = {};
  for (const ev of events) {
    counts[ev.kind] = (counts[ev.kind] || 0) + 1;
    const body = ev.kind === 'tool' ? `${ev.name} | ${ev.summary} [${ev.status}]`
      : ev.kind === 'toolUpdate' ? `${ev.toolUseId} -> ${ev.status}`
      : ev.kind === 'command' ? `/${ev.name} ${ev.args} => ${JSON.stringify((ev.output || '').slice(0, 80))}`
      : JSON.stringify(String(ev.text).slice(0, 100));
    console.log(`${ev.kind.padEnd(10)} ${body}`);
  }
  const ids = events.map((e) => e.id);
  console.log('\ncounts', counts, 'unique ids', new Set(ids).size === ids.length, 'status', T.deriveStatus(events, state));
  process.exit(0);
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'transcript-test-'));
process.env.CLAUDE_CONFIG_DIR = home;
const T = require('../src/transcript');

let n = 0;
const uid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
const ts = (s) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
const J = (o) => JSON.stringify(o);

const user = (content, extra = {}) => J({ type: 'user', uuid: uid(), timestamp: ts(n), isSidechain: false, message: { role: 'user', content }, ...extra });
const human = (text) => user(text, { origin: { kind: 'human' }, promptSource: 'typed' });
const asst = (msgId, block, stop = null, extra = {}) => J({ type: 'assistant', uuid: uid(), timestamp: ts(n), isSidechain: false, message: { id: msgId, role: 'assistant', content: [block], stop_reason: stop }, ...extra });
const result = (id, text, isError) => user([{ type: 'tool_result', tool_use_id: id, content: text, is_error: isError }]);
const sys = (subtype, extra = {}) => J({ type: 'system', subtype, uuid: uid(), timestamp: ts(n), isSidechain: false, ...extra });
const noise = () => J({ type: 'attachment', uuid: uid(), attachment: { type: 'hook_success' } });

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (pred()) return; await sleep(20); }
  assert.fail('timed out waiting');
}

// ---------------------------------------------------------------- pure parsing

test('cwd encoding and paths', () => {
  assert.equal(T.encodeProjectDir('/Users/me/projects/my app.v2'), '-Users-me-projects-my-app-v2');
  assert.equal(T.encodeProjectDir('/a/.claude/worktrees/x_y'), '-a--claude-worktrees-x-y');
  assert.equal(T.sessionFilePath('/w/p', 'abc'), path.join(home, 'projects', '-w-p', 'abc.jsonl'));
});

test('split assistant message, thinking dropped, stable ids, no duplicates', () => {
  const lines = [
    human('please do the thing'),
    asst('msg_1', { type: 'thinking', thinking: 'hmm', signature: 'x' }),
    asst('msg_1', { type: 'text', text: 'Sure, looking now.' }, 'tool_use'),
    asst('msg_1', { type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'npm test\nnpm run lint', description: 'run tests' } }, 'tool_use'),
  ];
  const a = T.parseLines(lines);
  assert.deepEqual(a.events.map((e) => e.kind), ['user', 'assistant', 'tool']);
  assert.equal(a.events[0].text, 'please do the thing');
  assert.equal(a.events[2].name, 'Bash');
  assert.equal(a.events[2].summary, 'npm test');
  assert.equal(a.events[2].status, 'running');
  // replaying the same lines into the same state yields nothing new
  assert.equal(T.parseLines(lines, a.state).events.length, 0);
  // fresh parse yields identical ids
  assert.deepEqual(T.parseLines(lines).events.map((e) => e.id), a.events.map((e) => e.id));
  assert.equal(T.deriveStatus(a.events, a.state), 'working');
});

test('tool use + result + error, display names and summaries', () => {
  const lines = [
    human('edit files'),
    asst('m2', { type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: '/x/y/extension.js' } }, 'tool_use'),
    result('r1', 'contents', false),
    asst('m3', { type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: '/x/y/z.md', old_string: 'a', new_string: 'b' } }, 'tool_use'),
    result('e1', 'String not found', true),
    asst('m4', { type: 'tool_use', id: 'n1', name: 'mcp__claude_ai_Notion__notion-update-page', input: { page_id: 'p' } }, 'tool_use'),
    asst('m4', { type: 'tool_use', id: 'n2', name: 'mcp__plugin_design_notion__notion-fetch', input: { id: 'p' } }, 'tool_use'),
    asst('m4', { type: 'tool_use', id: 'a1', name: 'Agent', input: { description: 'Survey the code', prompt: 'long', subagent_type: 'Explore' } }, 'tool_use'),
    result('n1', [{ type: 'text', text: 'ok' }]),
  ];
  const { events, state } = T.parseLines(lines);
  const tools = events.filter((e) => e.kind === 'tool');
  assert.deepEqual(tools.map((t) => [t.name, t.summary]), [
    ['Read', 'extension.js'], ['Edit', 'z.md'], ['Notion', 'update-page'], ['Notion', 'fetch'], ['Agent', 'Survey the code'],
  ]);
  const upd = events.filter((e) => e.kind === 'toolUpdate');
  assert.deepEqual(upd.map((u) => [u.toolUseId, u.status]), [['r1', 'done'], ['e1', 'error'], ['n1', 'done']]);
  assert.equal(T.deriveStatus(events, state), 'working'); // n2, a1 still running
  assert.equal(T.toolSummary('Bash', { command: 'x'.repeat(200) }).length, 80);
});

test('slash command with stdout (user stdout and system local_command forms)', () => {
  const caveat = user('<local-command-caveat>Caveat: run locally.</local-command-caveat>', { isMeta: true });
  const lines = [
    caveat,
    user('<command-name>/effort</command-name>\n  <command-message>effort</command-message>\n  <command-args>high</command-args>'),
    user('<local-command-stdout>Set effort to \u001b[1mhigh\u001b[22m</local-command-stdout>'),
    caveat,
    user('<command-name>/clear</command-name>\n  <command-message>clear</command-message>\n  <command-args></command-args>'),
    sys('local_command', { content: '<local-command-stdout></local-command-stdout>', commandRun: { command: 'clear', args: '' } }),
  ];
  const { events, state } = T.parseLines(lines);
  assert.deepEqual(events.map((e) => [e.kind, e.name, e.args, e.output]), [
    ['command', 'effort', 'high', 'Set effort to high'],
    ['command', 'clear', '', ''],
  ]);
  assert.equal(T.deriveStatus(events, state), 'done');
});

test('command whose output has not arrived yet is held, then flushed', () => {
  const a = T.parseLines([user('<command-name>/review</command-name><command-message>review</command-message><command-args>42</command-args>')]);
  assert.equal(a.events.length, 0);
  // skill expansion (meta) releases it and marks the turn as started
  const b = T.parseLines([user([{ type: 'text', text: 'Expanded skill prompt body' }], { isMeta: true })], a.state);
  assert.deepEqual(b.events.map((e) => [e.kind, e.name, e.args]), [['command', 'review', '42']]);
  assert.equal(T.deriveStatus(b.events, b.state), 'working');
  const c = T.parseLines([user('<command-name>/cost</command-name>')]);
  assert.equal(T.flushPending(c.state).length, 1);
  assert.equal(T.flushPending(c.state).length, 0);
});

test('meta / injected user entries ignored; interrupts and compaction are notices', () => {
  const lines = [
    user('<system-reminder>injected</system-reminder>', { isMeta: true }),
    user('<task-notification><status>completed</status></task-notification>', { origin: { kind: 'task-notification' }, promptSource: 'system' }),
    user('note from a peer', { isMeta: true, origin: { kind: 'peer', from: 'x' }, promptSource: 'system' }),
    user('summary of earlier conversation', { isCompactSummary: true }),
    user([{ type: 'text', text: 'Base directory for this skill: /x' }], { isMeta: true }),
    J({ type: 'user', uuid: uid(), isSidechain: true, message: { role: 'user', content: 'sidechain prompt' } }),
    J({ type: 'assistant', uuid: uid(), isSidechain: true, message: { id: 's', content: [{ type: 'text', text: 'sidechain' }] } }),
    noise(),
    J({ type: 'file-history-snapshot', messageId: 'x', snapshot: {} }),
    human('real question'),
    user([{ type: 'text', text: '[Request interrupted by user]' }]),
    sys('compact_boundary', { content: 'Conversation compacted', level: 'info' }),
    asst('err', { type: 'text', text: 'API Error: offline' }, 'stop_sequence', { isApiErrorMessage: true, error: 'server_error' }),
  ];
  const { events, state } = T.parseLines(lines);
  assert.deepEqual(events.map((e) => [e.kind, e.text]), [
    ['user', 'real question'], ['notice', 'Interrupted'], ['notice', 'Conversation compacted'], ['notice', 'API Error: offline'],
  ]);
  assert.equal(T.deriveStatus(events, state), 'done');
});

test('status: starting, needs-input, done on end_turn', () => {
  assert.equal(T.deriveStatus([]), 'starting');
  const a = T.parseLines([human('hi'), asst('q', { type: 'tool_use', id: 'q1', name: 'AskUserQuestion', input: { questions: [{ question: 'Which one?' }] } }, 'tool_use')]);
  assert.equal(T.deriveStatus(a.events, a.state), 'needs-input');
  const b = T.parseLines([human('hi'), asst('t', { type: 'text', text: 'All set.' }, 'end_turn')]);
  assert.equal(T.deriveStatus(b.events, b.state), 'done');
  assert.equal(T.deriveStatus(b.events), 'done');
});

// ---------------------------------------------------------------- following

const cwdA = path.join(home, 'work', 'proj a');
const dirA = path.join(home, 'projects', T.encodeProjectDir(cwdA));

function follower(sessionId, opts = {}) {
  const f = new T.TranscriptFollower({ cwd: cwdA, sessionId, pollMs: 30, ...opts });
  f.got = []; f.resets = []; f.statuses = [];
  f.on('events', (e) => f.got.push(...e));
  f.on('reset', (e) => f.resets.push(e));
  f.on('status', (s) => f.statuses.push(s));
  return f;
}

test('file appearing late, partial line across appends', async () => {
  const f = follower('sess-late');
  f.start();
  await sleep(100);
  assert.equal(f.allEvents().length, 0);
  assert.equal(f.status(), 'starting');
  fs.mkdirSync(dirA, { recursive: true });
  const file = path.join(dirA, 'sess-late.jsonl');
  const line = human('héllo wörld') + '\n';
  const buf = Buffer.from(line);
  const cut = buf.indexOf(Buffer.from('ö')) + 1; // split inside a multibyte char
  fs.writeFileSync(file, Buffer.concat([Buffer.from(noise() + '\n'), buf.slice(0, cut)]));
  await sleep(150);
  assert.equal(f.got.length, 0, 'partial line must not be parsed');
  fs.appendFileSync(file, buf.slice(cut));
  await until(() => f.got.length === 1);
  assert.equal(f.got[0].text, 'héllo wörld');
  assert.equal(f.status(), 'working');
  fs.appendFileSync(file, asst('m', { type: 'text', text: 'Done.' }, 'end_turn') + '\n');
  await until(() => f.got.length === 2);
  await until(() => f.status() === 'done');
  f.stop();
});

test('session switch via expectNewSession, claimed files not stolen', async () => {
  fs.mkdirSync(dirA, { recursive: true });
  fs.writeFileSync(path.join(dirA, 's1.jsonl'), human('first session') + '\n');
  fs.writeFileSync(path.join(dirA, 's2.jsonl'), human('other tile') + '\n');
  const f1 = follower('s1');
  const f2 = follower('s2');
  f1.start(); f2.start();
  await until(() => f1.allEvents().length === 1 && f2.allEvents().length === 1);
  const since = Date.now();
  await sleep(1100); // pre-existing files are older than the expectation window
  f1.expectNewSession(Date.now());
  await sleep(100);
  assert.equal(f1.sessionId, 's1', 'must not adopt an existing/claimed file');
  fs.writeFileSync(path.join(dirA, 's3.jsonl'),
    user('<command-name>/clear</command-name><command-message>clear</command-message><command-args></command-args>') + '\n' +
    sys('local_command', { content: '<local-command-stdout></local-command-stdout>', commandRun: { command: 'clear', args: '' } }) + '\n');
  await until(() => f1.resets.length === 1);
  assert.equal(f1.sessionId, 's3');
  assert.deepEqual(f1.resets[0].map((e) => [e.kind, e.name]), [['command', 'clear']]);
  assert.equal(f2.sessionId, 's2');
  fs.appendFileSync(path.join(dirA, 's3.jsonl'), human('after clear') + '\n');
  await until(() => f1.got.some((e) => e.text === 'after clear'));
  fs.appendFileSync(path.join(dirA, 's1.jsonl'), human('stale') + '\n');
  await sleep(150);
  assert.ok(!f1.got.some((e) => e.text === 'stale'), 'old file no longer followed');
  assert.ok(since > 0);
  f1.stop(); f2.stop();
});

const clearNow = () => user('<command-name>/clear</command-name><command-message>clear</command-message><command-args></command-args>', { timestamp: new Date().toISOString() });
const newDir = (name) => {
  const cwd = path.join(home, 'work', name);
  const dir = path.join(home, 'projects', T.encodeProjectDir(cwd));
  fs.mkdirSync(dir, { recursive: true });
  return { cwd, dir };
};
const past = (file, msAgo) => { const t = (Date.now() - msAgo) / 1000; fs.utimesSync(file, t, t); };

test('auto-follow /clear when own file was just written; continued-in marker', async () => {
  const { cwd, dir } = newDir('solo');
  fs.writeFileSync(path.join(dir, 'b1.jsonl'), human('one') + '\n');
  const f = new T.TranscriptFollower({ cwd, sessionId: 'b1', pollMs: 30 });
  const resets = []; const sessions = [];
  f.on('reset', (e) => resets.push(e));
  f.on('session', (s) => sessions.push(s));
  f.start();
  await sleep(100);
  fs.writeFileSync(path.join(dir, 'unrelated.jsonl'), human('someone else') + '\n');
  fs.appendFileSync(path.join(dir, 'b1.jsonl'), J({ type: 'cost-state' }) + '\n'); // CLI touches old file on /clear
  fs.writeFileSync(path.join(dir, 'b2.jsonl'), clearNow() + '\n');
  await until(() => f.sessionId === 'b2');
  fs.appendFileSync(path.join(dir, 'b2.jsonl'), J({ type: 'continued-in', continuedInSessionId: 'b3' }) + '\n');
  fs.writeFileSync(path.join(dir, 'b3.jsonl'), human('continued') + '\n');
  await until(() => f.sessionId === 'b3' && f.allEvents().some((e) => e.text === 'continued'));
  assert.equal(resets.length, 2);
  assert.deepEqual(sessions, ['b2', 'b3']);
  f.stop();
});

test('auto-follow does not steal another run\'s /clear file', async () => {
  // (a) own file never written
  const A = newDir('steal-a');
  const fa = new T.TranscriptFollower({ cwd: A.cwd, sessionId: 'mine', pollMs: 30 });
  fa.start();
  await sleep(60);
  fs.writeFileSync(path.join(A.dir, 'other.jsonl'), clearNow() + '\n');
  await sleep(1800);
  assert.equal(fa.sessionId, 'mine');
  fa.stop();
  // (b) own file exists but has been quiet for a while
  const B = newDir('steal-b');
  const own = path.join(B.dir, 'mine.jsonl');
  fs.writeFileSync(own, human('hi') + '\n');
  past(own, 60000);
  const fb = new T.TranscriptFollower({ cwd: B.cwd, sessionId: 'mine', pollMs: 30 });
  fb.start();
  await sleep(100);
  fs.writeFileSync(path.join(B.dir, 'other.jsonl'), clearNow() + '\n');
  // (c) /clear entry far from the file's birth
  fs.writeFileSync(path.join(B.dir, 'old-clear.jsonl'), user('<command-name>/clear</command-name>', { timestamp: new Date(Date.now() - 60000).toISOString() }) + '\n');
  await sleep(1800);
  assert.equal(fb.sessionId, 'mine');
  fb.stop();
});

test('discovery without sessionId (resume appends to an older file)', async () => {
  const { cwd, dir } = newDir('discover');
  const old = path.join(dir, 'old-session.jsonl');
  const older = path.join(dir, 'older.jsonl');
  fs.writeFileSync(old, human('earlier work') + '\n'); past(old, 3600e3);
  fs.writeFileSync(older, human('ancient') + '\n'); past(older, 7200e3);
  const busy = new T.TranscriptFollower({ cwd, sessionId: 'taken', pollMs: 30 });
  fs.writeFileSync(path.join(dir, 'taken.jsonl'), human('claimed by a tile') + '\n');
  busy.start();
  const since = Date.now();
  const f = new T.TranscriptFollower({ cwd, sessionId: null, discoverSince: since, pollMs: 30 });
  const sessions = [];
  f.on('session', (s) => sessions.push(s));
  f.start();
  await sleep(150);
  assert.equal(f.sessionId, null, 'nothing new yet; claimed and old files ignored');
  assert.ok(![...T._claimed].some((p) => /undefined|null\.jsonl/.test(p)));
  fs.appendFileSync(old, human('resumed prompt') + '\n');
  await until(() => f.sessionId === 'old-session');
  await until(() => f.allEvents().some((e) => e.text === 'resumed prompt'));
  assert.ok(f.allEvents().some((e) => e.text === 'earlier work'), 'full history of the resumed file');
  assert.deepEqual(sessions, ['old-session']);
  f.stop(); busy.stop();
});

test('perf: dir scan skipped when unchanged, only new names stat-ed', async () => {
  const { cwd, dir } = newDir('many');
  for (let k = 0; k < 2000; k++) fs.writeFileSync(path.join(dir, `f${k}.jsonl`), '');
  fs.writeFileSync(path.join(dir, 'me.jsonl'), human('x') + '\n');
  await sleep(500); // let FSEvents for the setup writes settle
  const realStat = fs.statSync;
  let stats = 0;
  fs.statSync = function (p, ...rest) {
    if (String(p).startsWith(dir + path.sep) && !String(p).endsWith('me.jsonl')) stats++;
    return realStat.call(this, p, ...rest);
  };
  try {
    const f = new T.TranscriptFollower({ cwd, sessionId: 'me', pollMs: 20 });
    f.start();
    await sleep(300); // first scans fill the cache
    const first = stats;
    assert.ok(first >= 2000 && first < 2100, `initial scan stats each file once (${first})`);
    await sleep(400);
    assert.equal(stats, first, 'no per-file stats while the dir is unchanged');
    fs.writeFileSync(path.join(dir, 'new-one.jsonl'), '');
    await sleep(300);
    assert.ok(stats - first >= 1 && stats - first < 50, `only the new name is stat-ed (${stats - first})`);
    f.stop();
  } finally {
    fs.statSync = realStat;
  }
});

test('perf: large backlog parsed in chunks; >20MB starts near the end', async () => {
  const { cwd, dir } = newDir('big');
  const lines = [];
  for (let k = 0; k < 9000; k++) lines.push(human(`prompt ${k}`));
  fs.writeFileSync(path.join(dir, 'big.jsonl'), lines.join('\n') + '\n');
  const f = new T.TranscriptFollower({ cwd, sessionId: 'big', pollMs: 1000 });
  let batches = 0;
  f.on('events', () => batches++);
  f.start();
  const syncCount = f.allEvents().length;
  assert.ok(syncCount < 9000, `start() must not parse everything synchronously (${syncCount})`);
  await until(() => f.allEvents().length === 9000);
  assert.ok(batches >= 4, `emitted in chunks (${batches})`);
  f.stop();

  const pad = 'x'.repeat(1000);
  const fd = fs.openSync(path.join(dir, 'huge.jsonl'), 'w');
  for (let k = 0; k < 21000; k++) fs.writeSync(fd, human(`p${k} ${pad}`) + '\n');
  fs.closeSync(fd);
  const g = new T.TranscriptFollower({ cwd, sessionId: 'huge', pollMs: 1000 });
  g.start();
  await until(() => g.allEvents().some((e) => e.text && e.text.startsWith('p20999 ')), 5000);
  const evs = g.allEvents();
  assert.equal(evs[0].kind, 'notice');
  assert.equal(evs[0].text, 'Earlier history not shown');
  assert.ok(evs.length > 3000 && evs.length < 7000, `about the last 5MB (${evs.length})`);
  assert.ok(evs.slice(1).every((e) => e.kind === 'user'), 'cut at a line boundary');
  g.stop();
});

test('stop() leaves no active handles', async () => {
  const { cwd, dir } = newDir('handles');
  fs.writeFileSync(path.join(dir, 'h.jsonl'), Array.from({ length: 5000 }, (_, k) => human(`q${k}`)).join('\n') + '\n');
  // Timers are unref'd and watchers non-persistent, so process._getActiveHandles() can't see
  // them; track them through wrappers instead (and check the process API as well).
  const live = new Set();
  const orig = { si: global.setInterval, ci: global.clearInterval, sim: global.setImmediate, cim: global.clearImmediate, w: fs.watch };
  global.setInterval = (...a) => { const t = orig.si(...a); live.add(t); return t; };
  global.clearInterval = (t) => { live.delete(t); return orig.ci(t); };
  global.setImmediate = (fn, ...a) => { const h = orig.sim((...x) => { live.delete(h); fn(...x); }, ...a); live.add(h); return h; };
  global.clearImmediate = (h) => { live.delete(h); return orig.cim(h); };
  fs.watch = (...a) => { const w = orig.w(...a); live.add(w); const c = w.close.bind(w); w.close = () => { live.delete(w); c(); }; return w; };
  const beforeHandles = process._getActiveHandles().length;
  try {
    const fl = [1, 2, 3].map((k) => new T.TranscriptFollower({ cwd, sessionId: k === 1 ? 'h' : null, pollMs: 20 }));
    fl.forEach((f) => f.start());
    fl[1].expectNewSession(Date.now());
    assert.ok(live.size >= 4, `timers, watchers and a parse chunk are live (${live.size})`);
    await sleep(5); // stop mid-parse too
    fl.forEach((f) => f.stop());
    assert.equal(live.size, 0, 'stop() cleared every timer, immediate and watcher');
    await sleep(50);
    assert.equal(process._getActiveHandles().length, beforeHandles);
  } finally {
    Object.assign(global, { setInterval: orig.si, clearInterval: orig.ci, setImmediate: orig.sim, clearImmediate: orig.cim });
    fs.watch = orig.w;
  }
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`ok   ${t.name}`);
    } catch (err) {
      failed++;
      console.log(`FAIL ${t.name}\n${err.stack}`);
    }
  }
  fs.rmSync(home, { recursive: true, force: true });
  console.log(`\n${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
