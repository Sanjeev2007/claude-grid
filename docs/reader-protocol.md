# Reader tiles — shared contract

Reader mode shows each Claude agent as a readable webview tile in the editor
grid instead of a raw terminal. The real `claude` CLI still runs, in a terminal
kept in the bottom panel; the tile renders that session's transcript and types
into that terminal.

Visual target: the approved mockup (dark VS Code look, user bubbles on the right,
folded tool chips, Working / Done / Needs you pill, input box, `>_` button).

## Files and owners

| File | Runs in | Owns |
| --- | --- | --- |
| `src/transcript.js` | extension host (Node, no `vscode` import) | finding + tailing the session JSONL, normalizing entries into events, status |
| `src/slashCommands.js` | extension host (Node, no `vscode` import) | listing slash commands and skills for autocomplete |
| `media/reader/reader.html`, `reader.css`, `reader.js` (+ optional `vendor/`) | webview | rendering events, input box, `/` autocomplete |
| `extension.js`, `package.json` | extension host | reader mode setting, spawning terminals + tiles, wiring messages |

No npm dependencies in the extension host. The webview may vendor one small
markdown library under `media/reader/vendor/` (no CDN at runtime; webviews are
offline and CSP-locked).

## Session file

The extension launches Claude as `<claudeCommand> --session-id <uuid>` with a
fresh `crypto.randomUUID()`, so the transcript is
`<claudeHome>/projects/<encoded cwd>/<uuid>.jsonl`, where `claudeHome` is
`$CLAUDE_CONFIG_DIR` or `~/.claude`. `/clear` (and similar) may start a new
session file; `src/transcript.js` handles following it.

## Normalized events (`src/transcript.js` → extension → webview)

Every event has a stable `id` (string, unique within the session) so re-sends
are idempotent.

```js
{ id, kind: "user", text, ts }                 // a real human prompt (not tool results, not meta/injected)
{ id, kind: "assistant", text, ts }            // markdown text block from the model
{ id, kind: "tool", toolUseId, name, summary, status: "running" | "done" | "error", ts }
{ id, kind: "toolUpdate", toolUseId, status: "done" | "error" }   // patches an earlier tool event
{ id, kind: "command", name, args, output, ts } // slash/local command the user ran, with its printed output if logged
{ id, kind: "notice", text, ts }               // compaction, API error, interrupted, etc.
```

- `name` for tools is a short display name: `Bash`, `Edit`, `Read`, `Notion`
  (MCP tools `mcp__claude_ai_Notion__notion-update-page` → `Notion`), `Agent`, …
- `summary` is one line: `npm test`, `extension.js`, `update-page`, the agent's
  description, etc. Max ~80 chars.
- Thinking blocks and sidechain entries are dropped.

## Status

`"starting" | "working" | "done" | "needs-input"`, computed by
`src/transcript.js` from the events, then refined by the extension: a terminal
bell while the last tool is still `running` means `needs-input` (a permission
prompt); a bell otherwise means `done`.

## Webview messages

Extension → webview:

```js
{ type: "init", name: "Claude 1", events: [...], status, commands: [...] }
{ type: "events", events: [...] }        // append; toolUpdate patches in place
{ type: "reset", events: [...] }         // session switched (e.g. /clear): replace all
{ type: "status", status, detail? }      // detail e.g. "Running Bash"
{ type: "commands", commands: [...] }
```

Command entry: `{ name: "review", description, source: "builtin" | "user" | "project" | "plugin", interactive: boolean }`.
`interactive: true` means it opens an arrow-key menu in the TUI (`/model`,
`/config`, `/resume`, `/theme`, `/mcp`, `/agents`, `/permissions`, …).

Webview → extension:

```js
{ type: "ready" }
{ type: "send", text }          // extension types it into the terminal and presses Enter
{ type: "showTerminal" }        // reveal the backing terminal
{ type: "interrupt" }           // send Esc to the terminal
```

When `send` text starts with an interactive command, the extension also reveals
the terminal.
