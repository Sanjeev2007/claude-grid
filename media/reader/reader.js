// Reader tile webview: renders one Claude session's normalized events (see
// docs/reader-protocol.md) and types into the real CLI through the extension.
// Plain browser JS, no build step. Markdown via vendor/marked.min.js (window.marked).
(function () {
  'use strict';

  const vscode = acquireVsCodeApi();
  const saved = vscode.getState() || {};

  const $ = (id) => document.getElementById(id);
  const els = {
    name: $('name'), termbtn: $('termbtn'), pill: $('pill'), pillText: $('pill').querySelector('.pill-text'),
    feed: $('feed'), items: $('items'), pending: $('pending'), working: $('working'),
    workingText: $('working').querySelector('.working-text'), jump: $('jump'),
    banner: $('banner'), bannerBtn: $('banner-btn'),
    ac: $('ac'), input: $('input'), send: $('send'), mode: $('mode'),
  };

  // ---------- state ----------
  let agentName = 'Claude';
  let status = 'starting';
  let detail = '';
  let commands = [];
  let initialized = false;

  const seen = new Map();          // event id -> event
  const tools = new Map();         // toolUseId -> { ev, li, group }
  const earlyToolStatus = new Map(); // toolUseId -> status, for toolUpdate before its tool
  const assistantNodes = new Map(); // event id -> .msg element
  let lastGroup = null;            // open tool group the next tool event joins
  let pendingSends = [];           // { text, el, timer }

  let history = Array.isArray(saved.history) ? saved.history.slice(-50) : [];
  let historyIndex = -1;
  let stick = saved.stick !== false;

  // ---------- helpers ----------
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function safeUrl(href) {
    if (!href) return null;
    try {
      const u = new URL(String(href).trim());
      if (u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'mailto:') return u.href;
    } catch (_) { /* relative or malformed */ }
    return null;
  }
  function stripAnsi(s) {
    return String(s || '')
      .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '')
      .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
      .replace(/\x1b[@-Z\\-_]/g, '')
      .replace(/<\/?local-command-std(out|err)>/g, '');
  }
  function norm(s) { return String(s || '').replace(/\s+/g, ' ').trim(); }
  function setTitleTs(node, ts) {
    if (!ts) return;
    const d = new Date(ts);
    if (!isNaN(d)) node.title = d.toLocaleString();
  }

  // ---------- markdown ----------
  let markedReady = false;
  if (window.marked && typeof window.marked.use === 'function') {
    window.marked.use({
      gfm: true,
      breaks: false,
      renderer: {
        // Raw HTML from the model is shown as text, never parsed.
        html(token) {
          const t = esc(token.text);
          return token.block ? '<p>' + t + '</p>' : t;
        },
        link(token) {
          const inner = this.parser.parseInline(token.tokens);
          const url = safeUrl(token.href);
          if (!url) return inner;
          const title = token.title ? ' title="' + esc(token.title) + '"' : '';
          return '<a href="' + esc(url) + '"' + title + '>' + inner + '</a>';
        },
        // No remote images (CSP blocks them anyway): show alt text as a link.
        image(token) {
          const url = safeUrl(token.href);
          const label = esc(token.text || 'image');
          return url ? '<a href="' + esc(url) + '">[' + label + ']</a>' : '[' + label + ']';
        },
      },
    });
    markedReady = true;
  }

  function renderMarkdown(target, text) {
    let html;
    try {
      html = markedReady ? window.marked.parse(String(text || '')) : null;
    } catch (_) { html = null; }
    if (html == null) {
      html = '<p>' + esc(text).replace(/\n/g, '<br>') + '</p>';
    }
    target.innerHTML = html;
    target.querySelectorAll('table').forEach((t) => {
      const wrap = el('div', 'table-wrap');
      t.parentNode.insertBefore(wrap, t);
      wrap.appendChild(t);
    });
  }

  // ---------- feed rendering ----------
  function clearFeed() {
    els.items.textContent = '';
    seen.clear(); tools.clear(); earlyToolStatus.clear(); assistantNodes.clear();
    lastGroup = null;
  }

  function addEvents(events) {
    if (!Array.isArray(events) || !events.length) return false;
    let added = false;
    for (const ev of events) {
      if (!ev || typeof ev !== 'object') continue;
      const id = ev.id != null ? String(ev.id) : ev.kind + ':' + (ev.toolUseId || ev.ts || Math.random());
      if (seen.has(id)) { updateExisting(id, ev); continue; }
      seen.set(id, ev);
      if (renderEvent(id, ev)) added = true;
    }
    updateEmpty();
    return added;
  }

  function renderEvent(id, ev) {
    switch (ev.kind) {
      case 'user': return renderUser(ev);
      case 'assistant': return renderAssistant(id, ev);
      case 'tool': return renderTool(ev);
      case 'toolUpdate': patchTool(ev.toolUseId, ev.status); return false;
      case 'command': return renderCommand(ev);
      case 'notice': return renderNotice(ev);
      default: return false;
    }
  }

  function updateExisting(id, ev) {
    const prev = seen.get(id);
    seen.set(id, ev);
    if (ev.kind === 'tool' && ev.status && prev.status !== ev.status) patchTool(ev.toolUseId, ev.status);
    if (ev.kind === 'assistant' && ev.text !== prev.text) {
      const node = assistantNodes.get(id);
      if (node) renderMarkdown(node, ev.text);
    }
  }

  function append(node) {
    lastGroup = null;
    els.items.appendChild(node);
    return true;
  }

  function renderUser(ev) {
    consumePending((p) => !p.isCommand && norm(p.text) === norm(ev.text), (p) => !p.isCommand);
    const n = el('div', 'you', ev.text);
    setTitleTs(n, ev.ts);
    return append(n);
  }

  function renderAssistant(id, ev) {
    if (!ev.text || !String(ev.text).trim()) return false;
    const n = el('div', 'msg');
    renderMarkdown(n, ev.text);
    setTitleTs(n, ev.ts);
    assistantNodes.set(id, n);
    return append(n);
  }

  function renderNotice(ev) {
    if (!ev.text) return false;
    const n = el('div', 'notice', ev.text);
    setTitleTs(n, ev.ts);
    return append(n);
  }

  function renderCommand(ev) {
    const name = String(ev.name || '').replace(/^\//, '');
    const args = ev.args ? String(ev.args).trim() : '';
    const full = '/' + name + (args ? ' ' + args : '');
    consumePending((p) => p.isCommand && norm(p.text) === norm(full), (p) => p.isCommand && norm(p.text).split(' ')[0] === '/' + name);
    const line = el('span', 'cmd-line');
    line.appendChild(el('span', 'cmd-name', '/' + name));
    if (args) line.appendChild(el('span', 'cmd-args', args));
    const output = stripAnsi(ev.output).replace(/\s+$/, '');
    let n;
    if (output) {
      n = el('details', 'cmd');
      const s = el('summary');
      s.appendChild(line);
      n.appendChild(s);
      n.appendChild(el('pre', 'cmd-out', output));
    } else {
      n = el('div', 'cmd');
      n.appendChild(line);
    }
    setTitleTs(n, ev.ts);
    return append(n);
  }

  const MARKS = { running: '●', done: '✓', error: '✕' };

  function renderTool(ev) {
    const key = ev.toolUseId != null ? String(ev.toolUseId) : null;
    if (key && tools.has(key)) { patchTool(key, ev.status); return false; }
    let created = false;
    if (!lastGroup) {
      const d = el('details', 'tool');
      const s = el('summary');
      const sum = el('span', 'tool-sum');
      const flag = el('span', 'tool-flag');
      s.append(sum, flag);
      const list = el('ul', 'steps');
      d.append(s, list);
      els.items.appendChild(d);
      lastGroup = { el: d, sum, flag, list, items: [] };
      created = true;
    }
    const st = (key && earlyToolStatus.get(key)) || ev.status || 'running';
    if (key) earlyToolStatus.delete(key);
    const li = el('li', 'step ' + st);
    const mark = el('span', 'step-mark', MARKS[st] || MARKS.running);
    mark.setAttribute('aria-label', st);
    li.append(mark, el('span', 'step-name', ev.name || 'Tool'));
    if (ev.summary) li.appendChild(el('span', 'step-text', ev.summary));
    if (ev.summary) li.title = (ev.name || '') + ' ' + ev.summary;
    lastGroup.list.appendChild(li);
    const rec = { ev: Object.assign({}, ev, { status: st }), li, mark, group: lastGroup };
    lastGroup.items.push(rec);
    if (key) tools.set(key, rec);
    updateGroup(lastGroup);
    return created;
  }

  function patchTool(toolUseId, st) {
    if (toolUseId == null || !st) return;
    const key = String(toolUseId);
    const rec = tools.get(key);
    if (!rec) { earlyToolStatus.set(key, st); return; }
    rec.ev.status = st;
    rec.li.className = 'step ' + st;
    rec.mark.textContent = MARKS[st] || MARKS.running;
    rec.mark.setAttribute('aria-label', st);
    updateGroup(rec.group);
  }

  function updateGroup(g) {
    const counts = new Map();
    let running = 0, errors = 0;
    for (const r of g.items) {
      const n = r.ev.name || 'Tool';
      counts.set(n, (counts.get(n) || 0) + 1);
      if (r.ev.status === 'running') running++;
      else if (r.ev.status === 'error') errors++;
    }
    const text = Array.from(counts, ([n, c]) => n + ' × ' + c).join(' · ');
    g.sum.textContent = text;
    g.el.title = text;
    if (errors) { g.flag.textContent = errors + ' failed'; g.flag.className = 'tool-flag err'; }
    else if (running) { g.flag.textContent = 'running'; g.flag.className = 'tool-flag run'; }
    else { g.flag.textContent = ''; g.flag.className = 'tool-flag'; }
  }

  function updateEmpty() {
    const empty = !els.items.firstChild && !els.pending.firstChild;
    els.feed.classList.toggle('is-empty', empty);
    els.items.setAttribute('data-empty', ended
      ? 'This session has ended.'
      : stuck
        ? 'Waiting for ' + agentName + ' to start\u2026'
        : agentName + ' is ready. Type a message or / for commands.');
  }

  // ---------- optimistic sends ----------
  function addPending(text) {
    const isCommand = text.startsWith('/');
    let n;
    if (isCommand) {
      n = el('div', 'cmd is-pending');
      const line = el('span', 'cmd-line');
      const sp = text.indexOf(' ');
      line.appendChild(el('span', 'cmd-name', sp < 0 ? text : text.slice(0, sp)));
      if (sp > 0) line.appendChild(el('span', 'cmd-args', text.slice(sp + 1)));
      n.appendChild(line);
    } else {
      n = el('div', 'you is-pending', text);
      n.title = 'Sending…';
    }
    els.pending.appendChild(n);
    const p = { text, el: n, isCommand, timer: 0 };
    // Commands may never come back as an event (e.g. /clear switches sessions).
    if (isCommand) p.timer = setTimeout(() => dropPending(p), 10000);
    pendingSends.push(p);
    updateEmpty();
  }
  function dropPending(p) {
    clearTimeout(p.timer);
    p.el.remove();
    pendingSends = pendingSends.filter((x) => x !== p);
    updateEmpty();
  }
  function consumePending(exact, fallback) {
    const p = pendingSends.find(exact) || pendingSends.find(fallback);
    if (p) dropPending(p);
  }

  // ---------- scrolling ----------
  function nearBottom() {
    const f = els.feed;
    return f.scrollHeight - f.scrollTop - f.clientHeight < 48;
  }
  function scrollToBottom() {
    els.feed.scrollTop = els.feed.scrollHeight;
    stick = true;
    els.jump.hidden = true;
  }
  function afterChange(hasNew) {
    if (stick) scrollToBottom();
    else if (hasNew) els.jump.hidden = false;
    saveSoon();
  }
  els.feed.addEventListener('scroll', () => {
    stick = nearBottom();
    if (stick) els.jump.hidden = true;
    saveSoon();
  }, { passive: true });
  els.jump.addEventListener('click', () => { scrollToBottom(); saveSoon(); });
  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(() => { if (stick) els.feed.scrollTop = els.feed.scrollHeight; }).observe(els.feed);
  }

  // Links never navigate the webview; the extension opens them.
  els.feed.addEventListener('click', (e) => {
    const a = e.target.closest && e.target.closest('a[href]');
    if (!a) return;
    e.preventDefault();
    const url = safeUrl(a.getAttribute('href'));
    if (url) vscode.postMessage({ type: 'openLink', url });
  });

  // ---------- persistence ----------
  let saveTimer = 0;
  function saveSoon() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      // Spread the last state first so keys we don't own (and tileId/sessionId,
      // used by the extension's WebviewPanelSerializer) are never dropped.
      const prev = vscode.getState() || {};
      vscode.setState(Object.assign({}, prev, {
        tileId: tileId != null ? tileId : prev.tileId,
        sessionId: sessionId != null ? sessionId : prev.sessionId,
        draft: els.input.value,
        scrollTop: els.feed.scrollTop,
        stick,
        history: history.slice(-50),
      }));
    }, 150);
  }
  // Seam ids from init/reset; saved immediately so a restored panel can re-link.
  let tileId = saved.tileId != null ? saved.tileId : null;
  let sessionId = saved.sessionId != null ? saved.sessionId : null;
  function takeIds(msg) {
    let changed = false;
    if (msg.tileId != null && msg.tileId !== tileId) { tileId = msg.tileId; changed = true; }
    if (msg.sessionId != null && msg.sessionId !== sessionId) { sessionId = msg.sessionId; changed = true; }
    if (changed) {
      clearTimeout(saveTimer);
      const prev = vscode.getState() || {};
      vscode.setState(Object.assign({}, prev, { tileId, sessionId }));
      saveSoon();
    }
  }

  // ---------- status ----------
  const LABELS = { starting: 'Starting', working: 'Working', done: 'Done', 'needs-input': 'Needs you' };
  function setStatus(s, d) {
    status = LABELS[s] ? s : 'starting';
    detail = d ? String(d) : '';
    els.pill.className = 'pill ' + status;
    updatePill();
    els.working.hidden = status !== 'working';
    els.workingText.textContent = detail || 'Working';
    if (status === 'done') settleRunningTools();
    if (status !== 'starting') { clearTimeout(stuckTimer); stuckTimer = 0; stuck = false; }
    else if (initialized && !stuckTimer && !stuck) armStuckTimer();
    updateBanner();
    updateEmpty();
    updateMode();
    afterChange(false);
  }

  // Before the stuck threshold a starting tile is idle and usable: "Ready".
  function updatePill() {
    const base = status === 'starting' ? (stuck ? 'Starting\u2026' : 'Ready') : LABELS[status];
    const label = (status === 'working' || status === 'starting') && detail ? detail : base;
    els.pillText.textContent = label;
    els.pill.title = label;
  }

  // A tool still "running" when the turn is done was interrupted or never
  // reported back; show it as finished rather than spinning forever.
  function settleRunningTools() {
    for (const [key, rec] of tools) if (rec.ev.status === 'running') patchTool(key, 'done');
  }

  // Stuck on Starting: Claude may be sitting on a login or trust prompt.
  const STUCK_MS = 15000;
  let stuckTimer = 0;
  let stuck = false;
  function armStuckTimer() {
    clearTimeout(stuckTimer);
    stuckTimer = setTimeout(() => {
      stuckTimer = 0;
      if (status === 'starting') { stuck = true; updatePill(); updateBanner(); updateEmpty(); afterChange(false); }
    }, STUCK_MS);
  }

  // One banner above the input, for whichever state needs the terminal.
  let ended = false;
  function updateBanner() {
    let kind = null;
    if (ended) kind = 'ended';
    else if (status === 'needs-input') kind = 'needs-input';
    else if (status === 'starting' && stuck) kind = 'stuck';
    els.banner.hidden = !kind;
    if (!kind) return;
    els.banner.className = 'banner ' + kind;
    const t = els.banner.querySelector('.banner-text');
    t.textContent = '';
    const [head, rest] = kind === 'ended'
      ? ['Session ended.', 'Claude has exited. The terminal has the last output.']
      : kind === 'stuck'
        ? ["Claude hasn't started yet.", 'It may be waiting on a login or trust prompt.']
        : ['Needs you.', 'Claude is waiting on a prompt in the terminal.'];
    t.append(el('strong', null, head), document.createTextNode(' ' + rest));
  }

  function setEnded(on) {
    ended = !!on;
    ta.disabled = ended;
    els.input.placeholder = ended ? 'Session ended' : 'Message ' + agentName + '\u2026';
    if (ended) { closeAc(); els.send.disabled = true; }
    else els.send.disabled = !ta.value.trim();
    els.feed.classList.toggle('is-ended', ended);
    updateBanner();
    updateEmpty();
    updateMode();
  }
  function updateMode() {
    els.mode.textContent = ended ? 'Session ended · use >_ to see the terminal'
      : status === 'working'
      ? 'Esc to interrupt · Enter to send · / for commands'
      : status === 'needs-input'
        ? 'Answer the prompt in the terminal · Enter to send'
        : 'Enter to send · Shift+Enter for a new line · / for commands';
  }

  function setName(n) {
    agentName = n ? String(n) : 'Claude';
    els.name.textContent = agentName;
    document.title = agentName;
    if (!ended) els.input.placeholder = 'Message ' + agentName + '…';
    els.input.setAttribute('aria-label', 'Message ' + agentName);
  }

  // ---------- input ----------
  const ta = els.input;
  function autoresize() {
    ta.style.height = 'auto';
    const cs = getComputedStyle(ta);
    const max = parseFloat(cs.maxHeight) || 220;
    const want = ta.scrollHeight + 2;
    ta.style.height = Math.max(38, Math.min(want, max)) + 'px';
    ta.style.overflowY = want > max ? 'auto' : 'hidden';
  }
  function onInputChanged() {
    autoresize();
    els.send.disabled = ended || !ta.value.trim();
    updateAutocomplete();
    saveSoon();
  }

  function send(raw) {
    const text = String(raw != null ? raw : ta.value).replace(/\s+$/, '').replace(/^\s+/, '');
    if (!text || ended) return;
    vscode.postMessage({ type: 'send', text });
    if (history[history.length - 1] !== text) history.push(text);
    if (history.length > 50) history = history.slice(-50);
    historyIndex = -1;
    ta.value = '';
    closeAc();
    onInputChanged();
    addPending(text);
    if (!text.startsWith('/') && (status === 'done' || (status === 'starting' && !stuck))) setStatus('working', '');
    scrollToBottom();
    saveSoon();
  }

  ta.addEventListener('input', () => { historyIndex = -1; onInputChanged(); });
  els.send.addEventListener('click', () => { send(); ta.focus(); });
  els.termbtn.addEventListener('click', () => vscode.postMessage({ type: 'showTerminal' }));
  els.bannerBtn.addEventListener('click', () => vscode.postMessage({ type: 'showTerminal' }));

  ta.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (acOpen()) {
      if (e.key === 'ArrowDown') { e.preventDefault(); moveAc(1); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); moveAc(-1); return; }
      if (e.key === 'Tab' && !e.shiftKey) { e.preventDefault(); completeAc(); return; }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        const item = acMatches[acIndex];
        const q = ta.value.slice(1);
        if (item && item.cmd.name.toLowerCase() === q.toLowerCase()) send('/' + item.cmd.name);
        else completeAc();
        return;
      }
      if (e.key === 'Escape') { e.preventDefault(); acDismissedFor = ta.value; closeAc(); return; }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      send();
      return;
    }
    if (e.key === 'Escape') {
      // Only while working: in a permission prompt Esc means "deny", and a
      // second Esc within ~1s opens the CLI's rewind menu, so throttle it.
      if (status === 'working') {
        e.preventDefault();
        const now = Date.now();
        if (now - lastInterrupt >= 1500) {
          lastInterrupt = now;
          vscode.postMessage({ type: 'interrupt' });
          flashMode('Interrupt sent');
        }
      }
      return;
    }
    if (e.key === 'ArrowUp' && !e.shiftKey && history.length) {
      const browsing = historyIndex >= 0 && ta.value === history[historyIndex];
      if ((ta.value === '' || browsing) && ta.selectionStart === ta.selectionEnd && (ta.value === '' || ta.selectionStart === 0 || browsing)) {
        e.preventDefault();
        historyIndex = historyIndex < 0 ? history.length - 1 : Math.max(0, historyIndex - 1);
        setInput(history[historyIndex]);
      }
      return;
    }
    if (e.key === 'ArrowDown' && historyIndex >= 0 && ta.value === history[historyIndex]) {
      e.preventDefault();
      historyIndex++;
      if (historyIndex >= history.length) { historyIndex = -1; setInput(''); }
      else setInput(history[historyIndex]);
    }
  });
  function setInput(v) {
    ta.value = v;
    const keep = historyIndex;
    onInputChanged();
    historyIndex = keep;
    ta.setSelectionRange(v.length, v.length);
  }
  let flashTimer = 0;
  let lastInterrupt = 0;
  function flashMode(msg) {
    els.mode.textContent = msg;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(updateMode, 1500);
  }

  // ---------- slash autocomplete ----------
  let acMatches = [];
  let acIndex = 0;
  let acDismissedFor = null;

  function acOpen() { return !els.ac.hidden; }
  function closeAc() {
    els.ac.hidden = true;
    ta.setAttribute('aria-expanded', 'false');
    ta.removeAttribute('aria-activedescendant');
  }

  // Returns { score, marks } or null. Higher score is better.
  function scoreCommand(cmd, q) {
    const name = String(cmd.name || '').toLowerCase();
    if (!q) return { score: 1, marks: [] };
    const range = (start, len) => Array.from({ length: len }, (_, i) => start + i);
    if (name === q) return { score: 1000, marks: range(0, q.length) };
    if (name.startsWith(q)) return { score: 900 - name.length, marks: range(0, q.length) };
    const wordRe = /[-_:./ ]/;
    for (let i = 1; i < name.length; i++) {
      if (wordRe.test(name[i - 1]) && name.startsWith(q, i)) return { score: 750 - i, marks: range(i, q.length) };
    }
    const at = name.indexOf(q);
    if (at >= 0) return { score: 600 - at, marks: range(at, q.length) };
    // fuzzy subsequence
    const marks = [];
    let j = 0, gaps = 0, last = -1;
    for (let i = 0; i < name.length && j < q.length; i++) {
      if (name[i] === q[j]) { if (last >= 0) gaps += i - last - 1; marks.push(i); last = i; j++; }
    }
    if (j === q.length) return { score: 400 - gaps * 4 - name.length, marks };
    const desc = String(cmd.description || '').toLowerCase();
    if (q.length >= 2 && desc.includes(q)) return { score: 100, marks: [] };
    return null;
  }

  function updateAutocomplete() {
    const v = ta.value;
    if (acDismissedFor !== null && v !== acDismissedFor) acDismissedFor = null;
    if (!/^\/\S*$/.test(v) || acDismissedFor === v || !commands.length) { closeAc(); return; }
    const q = v.slice(1).toLowerCase();
    const prevName = acOpen() && acMatches[acIndex] ? acMatches[acIndex].cmd.name : null;
    acMatches = [];
    for (const cmd of commands) {
      if (!cmd || !cmd.name) continue;
      const r = scoreCommand(cmd, q);
      if (r) acMatches.push({ cmd, score: r.score, marks: r.marks });
    }
    acMatches.sort((a, b) => b.score - a.score || String(a.cmd.name).localeCompare(String(b.cmd.name)));
    acMatches = acMatches.slice(0, 60);
    if (!acMatches.length) { closeAc(); return; }
    const keep = prevName ? acMatches.findIndex((m) => m.cmd.name === prevName) : -1;
    acIndex = keep >= 0 ? keep : 0;
    renderAc();
  }

  function renderAc() {
    els.ac.textContent = '';
    acMatches.forEach((m, i) => {
      const item = el('div', 'ac-item');
      item.id = 'ac-' + i;
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', i === acIndex ? 'true' : 'false');
      const nameEl = el('span', 'ac-name');
      const name = '/' + m.cmd.name;
      const marks = new Set(m.marks.map((k) => k + 1));
      let buf = '', inMark = false;
      const flush = () => {
        if (!buf) return;
        if (inMark) nameEl.appendChild(el('mark', null, buf)); else nameEl.appendChild(document.createTextNode(buf));
        buf = '';
      };
      for (let k = 0; k < name.length; k++) {
        const mk = marks.has(k);
        if (mk !== inMark) { flush(); inMark = mk; }
        buf += name[k];
      }
      flush();
      const badges = el('span', 'ac-badges');
      if (m.cmd.interactive) badges.appendChild(el('span', 'ac-int', 'opens in terminal'));
      const src = m.cmd.source || 'builtin';
      badges.appendChild(el('span', 'ac-src ' + src, src));
      item.append(nameEl, badges);
      if (m.cmd.description) item.appendChild(el('span', 'ac-desc', m.cmd.description));
      item.title = name + (m.cmd.description ? ' — ' + m.cmd.description : '');
      item.addEventListener('mousedown', (e) => { e.preventDefault(); acIndex = i; completeAc(); });
      els.ac.appendChild(item);
    });
    els.ac.hidden = false;
    ta.setAttribute('aria-expanded', 'true');
    ta.setAttribute('aria-activedescendant', 'ac-' + acIndex);
    const cur = els.ac.children[acIndex];
    if (cur && cur.scrollIntoView) cur.scrollIntoView({ block: 'nearest' });
  }

  function moveAc(delta) {
    if (!acMatches.length) return;
    acIndex = (acIndex + delta + acMatches.length) % acMatches.length;
    Array.from(els.ac.children).forEach((c, i) => c.setAttribute('aria-selected', i === acIndex ? 'true' : 'false'));
    ta.setAttribute('aria-activedescendant', 'ac-' + acIndex);
    const cur = els.ac.children[acIndex];
    if (cur && cur.scrollIntoView) cur.scrollIntoView({ block: 'nearest' });
  }

  function completeAc() {
    const m = acMatches[acIndex];
    if (!m) return;
    ta.value = '/' + m.cmd.name + ' ';
    ta.setSelectionRange(ta.value.length, ta.value.length);
    closeAc();
    onInputChanged();
    ta.focus();
  }

  ta.addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== ta) closeAc(); }, 0));
  ta.addEventListener('focus', updateAutocomplete);

  // ---------- messages from the extension ----------
  window.addEventListener('message', (e) => {
    const msg = e.data;
    if (!msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'init': {
        takeIds(msg);
        setName(msg.name);
        if (Array.isArray(msg.commands)) commands = msg.commands;
        clearFeed();
        addEvents(msg.events);
        updateEmpty();
        setStatus(msg.status, msg.detail);
        if (!initialized && saved.stick === false && typeof saved.scrollTop === 'number') {
          stick = false;
          els.feed.scrollTop = saved.scrollTop;
          stick = nearBottom();
        } else {
          scrollToBottom();
        }
        initialized = true;
        if (msg.ended) setEnded(true); else if (ended) setEnded(false);
        stuck = false;
        if (status === 'starting') armStuckTimer();
        break;
      }
      case 'events': {
        const added = addEvents(msg.events);
        afterChange(added);
        break;
      }
      case 'reset': {
        takeIds(msg);
        clearFeed();
        pendingSends.filter((p) => p.isCommand).forEach(dropPending);
        addEvents(msg.events);
        updateEmpty();
        scrollToBottom();
        break;
      }
      case 'status':
        setStatus(msg.status, msg.detail);
        break;
      case 'ended':
        setEnded(true);
        break;
      case 'commands':
        commands = Array.isArray(msg.commands) ? msg.commands : [];
        if (document.activeElement === ta) updateAutocomplete();
        break;
    }
  });

  // ---------- boot ----------
  if (typeof saved.draft === 'string' && saved.draft) ta.value = saved.draft;
  setName(agentName);
  setStatus('starting');
  onInputChanged();
  closeAc();
  updateEmpty();
  vscode.postMessage({ type: 'ready' });
})();
