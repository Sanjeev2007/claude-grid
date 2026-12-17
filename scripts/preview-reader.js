#!/usr/bin/env node
// Builds media/reader/preview.html: a standalone copy of the reader tile with
// CSS/JS inlined, a stubbed acquireVsCodeApi, and realistic sample events, so the
// tile can be opened in a normal browser. Output is generated; don't commit it.
//
//   node scripts/preview-reader.js
//   open media/reader/preview.html            (dark, needs-input)
//   open media/reader/preview.html?theme=light&status=working
//   ?scenario=empty | stuck (banner after 15 s) | ended
'use strict';

const fs = require('fs');
const path = require('path');

const dir = path.join(__dirname, '..', 'media', 'reader');
const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8');
const scriptSafe = (s) => s.replace(/<\/script/gi, '<\\/script');

const template = read('reader.html');
const css = read('reader.css');
const js = read('reader.js');
const vendor = read('vendor/marked.min.js');

let t = 0;
const ts = () => new Date(Date.UTC(2026, 9, 23, 14, 2, 0) + (t += 7000)).toISOString();
let n = 0;
const id = () => 'e' + ++n;

const answer = `## Grid layout refactor: what changed

I rewrote \`layoutGrid()\` so it no longer calls \`setEditorLayout\` with the **whole area**. That call was the reason five terminals left an empty tile.

### Summary

- **Root cause:** VS Code keeps empty groups around after \`setEditorLayout\`, so the 3 + 2 split had a ghost sixth cell.
- **Fix:** close empty groups first, then *distribute* sizes.
  - Runs once per reconcile, not per terminal.
  - Skips work when the grid is already the right shape.
- **Side effect:** focus now stays on the tile you clicked.

| Terminals | Before | After | Change |
| --- | :---: | ---: | --- |
| 3 | 1 × 3 | 1 × 3 | none |
| 4 | 2 × 2 | 2 × 2 | none |
| 5 | 2 × 3 (one empty) | 3 + 2 | fixed |
| 7 | 3 × 3 (two empty) | 4 + 3 | fixed |

\`\`\`js
async function reconcile(count) {
  await vscode.commands.executeCommand('workbench.action.closeEmptyGroups');
  const rows = count <= 3 ? [count] : [Math.ceil(count / 2), Math.floor(count / 2)];
  await setLayout(rows); // distribute evenly
}
\`\`\`

> Note: \`closeEmptyGroups\` is a no-op when nothing is empty, so it is safe to call every time.

1. Run \`npm test\` to check the reconcile cases.
2. Reload the window and open 5 agents.
   1. Each tile should be filled.
   2. No group should be empty.

---

Details are in the [VS Code API docs](https://code.visualstudio.com/api/references/vscode-api) and the CHANGELOG. Raw HTML stays text: <script>alert(1)</script> <b>not bold</b>, and [this link](javascript:alert(1)) is dropped.`;

const sampleEvents = [
  { id: id(), kind: 'user', text: 'The 5-terminal grid still leaves an empty tile. Find out why and fix it.', ts: ts() },
  { id: id(), kind: 'assistant', text: "I'll look at how the grid is laid out first.", ts: ts() },
];
const toolRun = [
  ['Read', 'extension.js'], ['Grep', 'setEditorLayout'], ['Read', 'src/grid.js'], ['Bash', 'git log --oneline -5'],
  ['Read', 'CHANGELOG.md'], ['Grep', 'closeEmptyGroups'], ['Edit', 'src/grid.js'], ['Edit', 'src/grid.js'],
  ['Bash', 'npm test'], ['Read', 'test/grid.test.js'], ['Edit', 'test/grid.test.js'], ['Bash', 'npm test'],
  ['Notion', 'update-page'], ['Notion', 'update-page'], ['Notion', 'fetch'], ['Edit', 'extension.js'],
  ['Read', 'package.json'], ['Bash', 'npx eslint src'], ['Grep', 'distribute'], ['Edit', 'src/grid.js'],
  ['Bash', 'npm test -- --grep reconcile'], ['Read', 'docs/reader-protocol.md'],
];
toolRun.forEach(([name, summary], i) => {
  sampleEvents.push({ id: id(), kind: 'tool', toolUseId: 'tu' + i, name, summary, status: i === 9 ? 'error' : 'done', ts: ts() });
});
sampleEvents.push({ id: id(), kind: 'assistant', text: answer, ts: ts() });
sampleEvents.push({ id: id(), kind: 'command', name: 'cost', args: '', output: '\u001b[1mTotal cost:\u001b[0m $0.42\nTotal duration (API): 3m 12s\nTotal code changes: 48 lines added, 19 lines removed', ts: ts() });
sampleEvents.push({ id: id(), kind: 'notice', text: 'Conversation compacted to save context.', ts: ts() });
sampleEvents.push({ id: id(), kind: 'user', text: 'Great. Now commit it and log the change to Notion.', ts: ts() });
sampleEvents.push({ id: id(), kind: 'tool', toolUseId: 'tuA', name: 'Bash', summary: 'git add -A && git commit -m "Fix 5-terminal grid"', status: 'done', ts: ts() });
sampleEvents.push({ id: id(), kind: 'tool', toolUseId: 'tuB', name: 'Notion', summary: 'update-page', status: 'running', ts: ts() });

const C = (name, description, source = 'builtin', interactive = false) => ({ name, description, source, interactive });
const commands = [
  C('add-dir', 'Add a new working directory'), C('agents', 'Manage agent configurations', 'builtin', true),
  C('bug', 'Submit feedback about Claude Code'), C('clear', 'Clear conversation history and free up context'),
  C('compact', 'Clear history but keep a summary in context'), C('config', 'Open config panel', 'builtin', true),
  C('context', 'Visualize current context usage'), C('cost', 'Show the total cost and duration of this session'),
  C('doctor', 'Diagnose and verify your Claude Code installation'), C('exit', 'Exit the REPL'),
  C('export', 'Export the current conversation to a file or clipboard'), C('help', 'Show help and available commands'),
  C('hooks', 'Manage hook configurations for tool events', 'builtin', true), C('ide', 'Manage IDE integrations', 'builtin', true),
  C('init', 'Initialize a new CLAUDE.md file with codebase documentation'), C('login', 'Sign in with your Anthropic account'),
  C('logout', 'Sign out from your Anthropic account'), C('mcp', 'Manage MCP servers', 'builtin', true),
  C('memory', 'Edit Claude memory files', 'builtin', true), C('model', 'Set the AI model for Claude Code', 'builtin', true),
  C('permissions', 'Manage allow and deny tool permission rules', 'builtin', true), C('pr-comments', 'Get comments from a GitHub pull request'),
  C('release-notes', 'View release notes'), C('resume', 'Resume a conversation', 'builtin', true),
  C('review', 'Review a pull request'), C('rewind', 'Restore the code and/or conversation to a previous point', 'builtin', true),
  C('security-review', 'Complete a security review of the pending changes'), C('status', 'Show Claude Code status', 'builtin', true),
  C('statusline', "Set up Claude Code's status line UI"), C('terminal-setup', 'Install Shift+Enter key binding for newlines'),
  C('theme', 'Change the theme', 'builtin', true), C('todos', 'List current todo items'),
  C('usage', 'Show plan usage limits'), C('vim', 'Toggle between Vim and Normal editing modes'),
  C('ship', 'Run tests, bump version, open a PR', 'user'), C('retro', 'Weekly engineering retrospective', 'user'),
  C('qa', 'Systematically QA test a web application', 'user'), C('investigate', 'Systematic debugging with root cause investigation', 'user'),
  C('release', 'Cut a VSIX and update CHANGELOG.md', 'project'), C('grid-check', 'Open 1 to 9 agents and screenshot each layout', 'project'),
  C('superset:orchestrate', 'Coordinate several agents on one task', 'plugin'), C('design:design-critique', 'Critique a UI screenshot', 'plugin'),
];

const sample = { name: 'Claude 2', events: sampleEvents, commands };

const stub = `
(function () {
  var params = new URLSearchParams(location.search);
  if (params.get('theme') === 'light') {
    document.body.classList.add('vscode-light');
    var s = document.documentElement.style;
    var light = {
      '--vscode-editor-background': '#ffffff', '--vscode-editor-foreground': '#1f2328',
      '--vscode-editorGroupHeader-tabsBackground': '#f3f3f3', '--vscode-input-background': '#ffffff',
      '--vscode-input-border': '#cecece', '--vscode-textCodeBlock-background': '#f2f2f2',
      '--vscode-panel-border': '#e1e1e1', '--vscode-descriptionForeground': '#616161',
      '--vscode-textLink-foreground': '#005fb8', '--vscode-focusBorder': '#005fb8',
      '--vscode-testing-iconPassed': '#2a8a4a', '--vscode-editorWarning-foreground': '#9a6700',
      '--vscode-errorForeground': '#c72e2e', '--vscode-widget-shadow': 'rgba(0,0,0,0.16)',
      '--vscode-editorSuggestWidget-background': '#f8f8f8', '--vscode-editorSuggestWidget-selectedBackground': '#e4eefa'
    };
    for (var k in light) s.setProperty(k, light[k]);
  } else {
    document.body.classList.add('vscode-dark');
  }
  var state = null, seq = 0;
  function post(m) { window.postMessage(m, '*'); }
  window.__sent = [];
  window.acquireVsCodeApi = function () {
    return {
      getState: function () { return state; },
      setState: function (s) { state = s; },
      postMessage: function (m) {
        window.__sent.push(m);
        console.log('[webview -> extension]', JSON.stringify(m));
        if (m.type === 'ready') {
          var data = ${scriptSafe(JSON.stringify(sample))};
          var scenario = params.get('scenario');
          if (scenario === 'empty' || scenario === 'stuck') {
            // Fresh tile: no session file until the first prompt. 'stuck' shows its banner after 15 s.
            post({ type: 'init', name: 'Claude 1', events: [], commands: data.commands, status: 'starting' });
            return;
          }
          post({ type: 'init', name: data.name, events: data.events, commands: data.commands, status: 'working', detail: 'Running Notion' });
          if (scenario === 'ended') {
            setTimeout(function () {
              post({ type: 'events', events: [{ id: 'end1', kind: 'notice', text: 'Claude exited.' }] });
              post({ type: 'status', status: 'done' });
              post({ type: 'ended' });
            }, 60);
            return;
          }
          var st = params.get('status') || 'needs-input';
          setTimeout(function () { post({ type: 'events', events: data.events.slice(-4) }); }, 50);
          setTimeout(function () { post(st === 'working' ? { type: 'status', status: 'working', detail: 'Running Notion' } : { type: 'status', status: st }); }, 80);
          if (params.get('ac')) setTimeout(function () {
            var ta = document.getElementById('input'); ta.focus(); ta.value = params.get('ac'); ta.dispatchEvent(new Event('input'));
          }, 120);
        }
        if (m.type === 'send') {
          var k = ++seq;
          setTimeout(function () {
            if (m.text.charAt(0) === '/') {
              var sp = m.text.indexOf(' ');
              post({ type: 'events', events: [{ id: 'c' + k, kind: 'command', name: (sp < 0 ? m.text : m.text.slice(0, sp)).slice(1), args: sp < 0 ? '' : m.text.slice(sp + 1), output: 'Ran ' + m.text }] });
              return;
            }
            post({ type: 'events', events: [{ id: 'u' + k, kind: 'user', text: m.text, ts: new Date().toISOString() }] });
            post({ type: 'status', status: 'working', detail: 'Running Bash' });
            post({ type: 'events', events: [{ id: 't' + k, kind: 'tool', toolUseId: 'x' + k, name: 'Bash', summary: 'echo ok', status: 'running' }] });
          }, 700);
          setTimeout(function () {
            post({ type: 'events', events: [{ id: 'tu' + k, kind: 'toolUpdate', toolUseId: 'x' + k, status: 'done' }, { id: 'a' + k, kind: 'assistant', text: 'Got it: **' + m.text.replace(/[*_]/g, '') + '**' }] });
            post({ type: 'status', status: 'done' });
          }, 2200);
        }
      }
    };
  };
})();`;

let html = template
  .replace(/<meta http-equiv="Content-Security-Policy"[^>]*>\s*/, '')
  .replace(/<link rel="stylesheet" href="\{\{cssUri\}\}">/, () => '<style>\n' + css + '\n</style>')
  .replace(/<script nonce="\{\{nonce\}\}" src="\{\{vendorUri\}\}"><\/script>/, () => '<script>' + stub + '</script>\n  <script>' + scriptSafe(vendor) + '</script>')
  .replace(/<script nonce="\{\{nonce\}\}" src="\{\{jsUri\}\}"><\/script>/, () => '<script>\n' + scriptSafe(js) + '\n</script>');

if (/\{\{\w+\}\}/.test(html)) throw new Error('Unreplaced placeholder in preview: ' + html.match(/\{\{\w+\}\}/)[0]);

const out = path.join(dir, 'preview.html');
fs.writeFileSync(out, html);
console.log('Wrote ' + path.relative(process.cwd(), out));
