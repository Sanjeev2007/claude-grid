#!/usr/bin/env node
'use strict';
// Smoke test for the grid layout pass (layoutAgents → placeTiles / placeTabs)
// and quickLaunchColumn, against a mocked `vscode` whose editor-group model and
// commands follow the real workbench handlers (checked against Cursor 3.27's
// bundle): `moveActiveEditor` {to:"position",by:"group",value:k} moves the
// active editor of the active group into the k-th group; an unknown command id
// (e.g. "workbench.action.moveActiveEditor") rejects with "command not found".
//   node scripts/test-layout.js

const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const Module = require('module');

// --- mock workbench ----------------------------------------------------------
class TabInputTerminal {}
class TabInputWebview {}
class TabInputText { constructor(uri) { this.uri = uri; } }

const wb = {
  groups: [{ editors: [], active: null }], // grid order
  activeGroup: 0,
  activeTerminal: undefined,
  terminals: [],
  calls: [],
  reset() {
    this.groups = [{ editors: [], active: null }];
    this.activeGroup = 0;
    this.activeTerminal = undefined;
    this.terminals = [];
    this.calls = [];
  },
  findEditor(ed) {
    for (let g = 0; g < this.groups.length; g++) {
      const i = this.groups[g].editors.indexOf(ed);
      if (i >= 0) return { g, i };
    }
    return null;
  },
  activate(ed) {
    const at = this.findEditor(ed);
    if (!at) return;
    this.activeGroup = at.g;
    this.groups[at.g].active = ed;
    this.activeTerminal = ed.terminal || this.activeTerminal;
  },
  addEditor(ed, col) {
    // col: 1-based group, -1 Active, -2 Beside; past the end ⇒ new group.
    let g;
    if (col === -1) g = this.activeGroup;
    else if (col === -2) {
      g = this.activeGroup + 1;
      this.groups.splice(g, 0, { editors: [], active: null });
    } else {
      g = col - 1;
      while (this.groups.length <= g) this.groups.push({ editors: [], active: null });
    }
    this.groups[g].editors.push(ed);
    this.activate(ed);
  },
  removeEmptyGroupsExceptOne() {},
};

function leafCount(layout) {
  const walk = (node) => (node.groups && node.groups.length ? node.groups.reduce((s, c) => s + walk(c), 0) : 1);
  return walk(layout);
}

const commands = {
  'workbench.action.joinAllGroups'() {
    const all = wb.groups.flatMap((g) => g.editors);
    const act = wb.groups[wb.activeGroup].active;
    wb.groups = [{ editors: all, active: act || all[0] || null }];
    wb.activeGroup = 0;
  },
  'vscode.setEditorLayout'(layout) {
    const n = leafCount(layout);
    // applyLayout keeps groups in order; surplus groups' editors merge into the last kept.
    while (wb.groups.length > n) {
      const extra = wb.groups.pop();
      wb.groups[wb.groups.length - 1].editors.push(...extra.editors);
    }
    while (wb.groups.length < n) wb.groups.push({ editors: [], active: null });
    if (wb.activeGroup >= n) wb.activeGroup = n - 1;
  },
  moveActiveEditor(args) {
    const src = wb.groups[wb.activeGroup];
    const ed = src.active;
    if (!ed) return;
    assert.equal(args.by, 'group');
    let target;
    if (args.to === 'position') target = (args.value ?? 1) - 1;
    else throw new Error('mock: unsupported to=' + args.to);
    if (!wb.groups[target] || target === wb.activeGroup) return;
    src.editors.splice(src.editors.indexOf(ed), 1);
    src.active = src.editors[src.editors.length - 1] || null;
    wb.groups[target].editors.push(ed);
    wb.activate(ed);
  },
  'workbench.action.focusFirstEditorGroup'() { wb.activeGroup = 0; },
  'workbench.action.openEditorAtIndex'(i) {
    const ed = wb.groups[wb.activeGroup].editors[i];
    if (ed) wb.activate(ed);
  },
};

function tabGroupsView() {
  return wb.groups.map((g, gi) => {
    const view = { viewColumn: gi + 1, isActive: gi === wb.activeGroup };
    view.tabs = g.editors.map((ed) => ({
      label: ed.terminal ? ed.terminal.name : ed.label,
      input: ed.input,
      isActive: g.active === ed,
      group: view,
    }));
    view.activeTab = view.tabs.find((t) => t.isActive);
    return view;
  });
}

let cache = null;
const window = {
  get tabGroups() {
    const all = tabGroupsView();
    return { all, activeTabGroup: all[wb.activeGroup] };
  },
  get activeTerminal() { return wb.activeTerminal; },
  get terminals() { return wb.terminals; },
  createTerminal(opts) {
    const t = makeTerminal(opts.name, opts.location);
    return t;
  },
};

function makeTerminal(name, location) {
  const t = {
    name,
    exitStatus: undefined,
    creationOptions: { name, location },
    processId: Promise.resolve(undefined),
    show() { setTimeout(() => wb.activate(ed), 5); }, // async like the real reveal
    sendText() {},
    dispose() {},
  };
  const ed = { terminal: t, input: new TabInputTerminal() };
  const vc = location && location.viewColumn;
  wb.addEditor(ed, vc === undefined ? -1 : vc);
  wb.terminals.push(t);
  return t;
}

function openFile(label, col) {
  const ed = { label, input: new TabInputText(label) };
  wb.addEditor(ed, col === undefined ? -1 : col);
  return ed;
}

const logLines = [];
const vscodeMock = new Proxy(
  {
    TabInputTerminal,
    TabInputWebview,
    TabInputText,
    ViewColumn: { Active: -1, Beside: -2, One: 1, Two: 2, Three: 3 },
    TerminalLocation: { Panel: 1, Editor: 2 },
    env: { appName: 'Mock Code' },
    window,
    commands: {
      async executeCommand(id, ...args) {
        wb.calls.push(id);
        const fn = commands[id];
        if (!fn) throw new Error(`command '${id}' not found`);
        return fn(...args);
      },
      registerCommand() { return { dispose() {} }; },
    },
    workspace: {
      getConfiguration() {
        return { get: (k, d) => ({ diagnostics: true, maxColumns: 3 })[k] ?? d };
      },
      workspaceFolders: undefined,
    },
    Uri: { file: (p) => ({ fsPath: p, path: p }), joinPath: () => ({}) },
  },
  { get: (o, k) => (k in o ? o[k] : function () { return { dispose() {} }; }) }
);

const origLoad = Module._load;
Module._load = function (req, ...rest) {
  if (req === 'vscode') return vscodeMock;
  return origLoad.call(this, req, ...rest);
};

// Load extension.js with a test-only export of its internals.
const file = path.join(__dirname, '..', 'extension.js');
const src =
  fs.readFileSync(file, 'utf8') +
  `\nmodule.exports.__t = { owned, layoutAgents, quickLaunchColumn, ownTileTabCount,
     setOutput: (c) => { outputChannel = c; }, setTabModel: (v) => { tabModelSeesTerminals = v; } };\n`;
const m = new Module(file, module);
m.filename = file;
m.paths = Module._nodeModulePaths(path.dirname(file));
m._compile(src, file);
const T = m.exports.__t;
T.setOutput({ appendLine: (l) => logLines.push(l) });

// Snapshot: each group's labels, e.g. [["Claude 1","2.1.312"],["Claude 2"]].
const snap = () => wb.groups.map((g) => g.editors.map((e) => (e.terminal ? e.terminal.name : e.label)));

let failures = 0;
async function test(name, fn) {
  wb.reset();
  T.owned.clear();
  T.setTabModel(true);
  logLines.length = 0;
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (err) {
    failures++;
    console.log(`FAIL ${name}\n     ${err.message}`);
    console.log(logLines.map((l) => '     | ' + l).join('\n'));
  }
}

(async () => {
  await test('2-agent preset beside a foreign "2.1.312" terminal → 2 columns, one agent each', async () => {
    makeTerminal('2.1.312', { viewColumn: -1 }); // user's own claude, not ours
    const a = makeTerminal('Claude 1', { viewColumn: -1 });
    const b = makeTerminal('Claude 2', { viewColumn: -1 });
    T.owned.add(a);
    T.owned.add(b);
    assert.equal(T.ownTileTabCount(), 2);
    await T.layoutAgents([a, b]);
    assert.deepEqual(snap(), [['2.1.312', 'Claude 1'], ['Claude 2']]);
    assert.ok(!wb.calls.includes('workbench.action.moveActiveEditor'));
    assert.ok(logLines.some((l) => /after layout: .*1\[.*Claude 1.*\] .*2\[.*Claude 2\]/.test(l)), 'groups snapshot logged');
  });

  await test('4-agent preset with open files → 2x2 grid, files behind tile 1', async () => {
    openFile('notes.md');
    const ts = [1, 2, 3, 4].map((i) => makeTerminal(`Claude ${i}`, { viewColumn: -1 }));
    ts.forEach((t) => T.owned.add(t));
    await T.layoutAgents(ts);
    assert.deepEqual(snap(), [['notes.md', 'Claude 1'], ['Claude 2'], ['Claude 3'], ['Claude 4']]);
  });

  await test('stale handles after reload → tab-model path places only our tabs', async () => {
    makeTerminal('2.1.312', { viewColumn: -1 });
    makeTerminal('Claude 1', { viewColumn: -1 });
    makeTerminal('Claude 2', { viewColumn: -1 });
    makeTerminal('Claude 3', { viewColumn: -1 });
    // owned is empty (stale); min 2 like rearrange
    await T.layoutAgents([], { min: 2 });
    assert.equal(wb.groups.length, 3);
    assert.deepEqual(snap().map((g) => g.filter((l) => /^Claude/.test(l))), [['Claude 1'], ['Claude 2'], ['Claude 3']]);
  });

  await test('quickLaunchColumn: no editors → Active (no empty split)', async () => {
    assert.equal(T.quickLaunchColumn(), -1);
  });
  await test('quickLaunchColumn: active group empty next to a file group → Active', async () => {
    openFile('a.ts', 1);
    wb.groups.push({ editors: [], active: null });
    wb.activeGroup = 1;
    assert.equal(T.quickLaunchColumn(), -1);
  });
  await test('quickLaunchColumn: an empty group elsewhere is filled', async () => {
    wb.groups.push({ editors: [], active: null });
    openFile('a.ts', 2);
    wb.activeGroup = 1;
    assert.equal(T.quickLaunchColumn(), 1);
  });
  await test('quickLaunchColumn: only files open → Beside', async () => {
    openFile('a.ts');
    assert.equal(T.quickLaunchColumn(), -2);
  });
  await test('quickLaunchColumn: agents open → Active (joins grid)', async () => {
    openFile('a.ts');
    const a = makeTerminal('Claude 1', { viewColumn: -2 });
    T.owned.add(a);
    wb.activeGroup = 0;
    assert.equal(T.quickLaunchColumn(), -1);
  });

  if (failures) {
    console.log(`\n${failures} failure(s)`);
    process.exit(1);
  }
  console.log('\nall layout tests passed');
  process.exit(0);
})();
