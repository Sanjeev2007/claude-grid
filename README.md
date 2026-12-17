# Agent Grid

A small VS Code / Cursor extension that opens grids of **Claude Code** and
**Codex CLI** terminals in the editor area. You can see what each agent is
working on, and it plays a sound or shows a banner when one finishes or needs
you.

_Formerly Codex Grid, and Claude Grid before that. Internal ids still say
`claude-terminals` / `claudeTerminals.*`, so your settings and keybindings
carry over._

<!-- Screenshot: add media/screenshots/cursor.png (Agent Grid sidebar + a grid) here. -->

## Features

- **Presets.** Pick **2–6 Agents** and that many terminals open, tiled into a
  grid, each running the selected agent in your workspace folder. The grid
  starts each command right away, then lays out the tiles in one
  deterministic pass, so it doesn't flicker.
- **Sidebar** (Agent Grid icon in the activity bar) with two views:
  - **Presets**: a Codex / Claude switch, **+ Add** (one more terminal), the
    presets as a vertical list with a grid thumbnail each, and a footer with
    **Regrid**, **Grid all** (every editor tab), **Close all**, and
    **Edit** (opens the settings). It follows your editor theme.
  - **Running**: this project's agents. Each row shows the agent's name, a
    one-line task (the title Claude Code sets), and a status: working, needs
    input, done, idle, or **Agent exited**. Click a row to jump to that
    terminal, or click × to close it. The title-bar toggle switches to
    **All projects**, which lists agents from every window of this editor,
    grouped by folder.
- **Picks up resumed agents.** Agents you start by hand or that come back after
  a restart (a `claude --resume` in a tab restored as "zsh") are detected from
  shell integration, Claude Code's title, or the tab name. They're listed as
  "Claude (resumed) N" / "Codex (resumed) N" when they run inside this
  workspace, and Regrid and Close all include them.
- **Quick Launch**: `ctrl+cmd+n` on macOS, `ctrl+shift+alt+n` on Windows and
  Linux. It opens one more terminal running whichever agent you launched last
  (Claude or Codex). Once you have two or more agents, it re-tiles them
  automatically.
- **Auto-regrid on close.** When you close an agent, the remaining ones re-tile
  to fill the gap.
- **Spillover.** If a launch would put more than `spilloverThreshold` agents
  in one window, the extra agents open in a new window.
- **Sounds and notifications** when an agent finishes or needs your input
  (see below).
- **Close all** only closes the agents this extension owns.

Everything is also available from the Command Palette under **Agent Grid:**
Open Preset…, Add One Terminal, Quick Launch Last-Used Agent, Rearrange Into
Grid, Grid All Editor Tabs, and Close All Terminals.

## Prerequisites

Install the CLI(s) you want and sign in once in a normal terminal:

```sh
# Codex CLI
curl -fsSL https://chatgpt.com/codex/install.sh | sh
# Claude Code: see https://docs.claude.com/en/docs/claude-code
```

The command must be on your `PATH`. If it isn't, set
`claudeTerminals.codexCommand` / `claudeTerminals.claudeCommand` to its full
path.

## Set it up with Claude Code (or Codex)

Clone this repo, open it in your editor, and paste this prompt:

```text
Set up the Agent Grid VS Code extension from this folder for permanent
use on my machine:

1. Symlink this folder into my extensions directory
   (~/.vscode/extensions/claude-terminals — use ~/.vscode-insiders/... if I run
   Insiders, or ~/.cursor/extensions/... if I run Cursor) so the sidebar and
   commands are always available.
2. Enable the proposed API used by the bell fallback for notifications: add
   "local.claude-terminals" to the "enable-proposed-api" array in
   ~/.vscode/argv.json (~/.cursor/argv.json on Cursor; create the file / array
   if missing), without clobbering anything already there.
3. Tell me to fully quit and reopen the editor.

Show me what you changed before restarting.
```

## Manual install

- **Run from source:** open this folder and press **F5**. That opens an
  Extension Development Host with the extension loaded.
- **Permanent (symlink):** link the folder into your extensions directory and
  restart the editor.

  ```sh
  ln -s "$(pwd)" ~/.vscode/extensions/claude-terminals
  # VS Code Insiders: ~/.vscode-insiders/extensions/claude-terminals
  # Cursor:           ~/.cursor/extensions/claude-terminals
  ```

- **.vsix:**

  ```sh
  npm install -g @vscode/vsce
  vsce package --allow-missing-repository
  code --install-extension claude-terminals-0.0.1.vsix
  ```

**Cursor** is a VS Code fork, so everything works the same. Only the paths
change: `~/.cursor/extensions` and `~/.cursor/argv.json`. Fully quit and reopen
it with ⌘Q, because a window reload doesn't re-read `argv.json`.

## Presets

Click **Edit** in the sidebar, or search Settings for "Agent Grid":

```jsonc
{
  "claudeTerminals.agent": "codex",          // or "claude"; the sidebar switch sets this
  "claudeTerminals.codexCommand": "codex",
  "claudeTerminals.claudeCommand": "claude",
  "claudeTerminals.presets": [
    // simple: N terminals running the selected agent
    { "name": "4 Agents", "count": 4 },

    // advanced: per-terminal name, folder and command
    {
      "name": "Review setup",
      "terminals": [
        { "name": "api", "cwd": "api", "command": "claude" },
        { "name": "web", "cwd": "web", "command": "codex" },
        { "name": "notes", "command": "claude --model opus" }
      ]
    }
  ]
}
```

- `cwd` is relative to the workspace folder, or an absolute path.
- An explicit `command` always wins. Otherwise the terminal runs the selected
  agent's command.
- The sidebar and the "Open Preset…" picker only list presets with 2–6
  terminals. Larger presets are hidden. **+ Add** and Quick Launch have no
  limit.

## Sounds and notifications

When an agent **finishes a turn** or **needs your input** (a permission prompt
or a question), Agent Grid plays a sound and shows a system banner, such as
"Claude 3 finished" or "Claude 3 needs your input — …".

- **Quick turns stay silent.** Only turns that run for a minute or more alert.
  If an agent needs your input sooner, the alert waits until the one-minute mark
  and is skipped if you've answered by then. Change the limit with
  `claudeTerminals.notifyMinSeconds` (`0` = always alert).
- **Sounds:** a rising two-note chime for *needs input*, and a soft, low,
  falling pair for *done*. They play even while the window is focused, but are
  skipped when that agent's own tab is the one in front of you. They're
  generated by `node scripts/generate-sounds.js` into `media/sounds/`.
- **macOS banners** come from a bundled helper app,
  `media/notifier/Agent Grid.app`, so they show the Agent Grid name and icon.
  Clicking a banner brings the editor forward and reveals that terminal. The
  first banner makes macOS ask you to allow notifications for "Agent Grid". If
  you deny it or the helper can't run, banners fall back to
  `terminal-notifier`, then `osascript`, then an in-window message. Rebuild the
  helper with `scripts/build-notifier.sh` (needs the Xcode command-line tools).
  Linux uses `notify-send`, and Windows shows an in-window message.

**How events are detected.** Agents launched by the grid get hooks that apply
only to that process. Your own config files are never edited.

- **Claude** starts with `--settings <tmpdir>/…-hooks.json`, which is merged
  over your own settings. Its `UserPromptSubmit` hook marks when a turn starts
  (the prompt text isn't saved), `Stop` / `StopFailure` mean done, and
  `Notification` means needs input.
- **Codex** starts with `-c 'notify=[...]'`, which reports done only. The
  wrapper then runs your own `notify` program from `~/.codex/config.toml`, so
  that keeps working.
- Hooks only go on plain `claude …` / `codex …` commands, and aren't used on
  Windows.
- **Bell fallback.** Other cases fall back to the terminal bell. That needs
  the `terminalDataWriteEvent` proposed API. Add
  `{ "enable-proposed-api": ["local.claude-terminals"] }` to
  `~/.vscode/argv.json` (or `~/.cursor/argv.json`) and fully restart. Without
  it, the fallback does nothing and everything else still works.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `claudeTerminals.agent` | `codex` | Agent launched by presets / + Add (`codex` or `claude`). |
| `claudeTerminals.codexCommand` | `codex` | Command used for Codex. |
| `claudeTerminals.claudeCommand` | `claude` | Command used for Claude. |
| `claudeTerminals.presets` | 2–6 Agents | Presets (see above). |
| `claudeTerminals.maxColumns` | `3` | Max terminals per row. Use fewer rows when possible, then balance them. |
| `claudeTerminals.spilloverThreshold` | `6` | Max terminals per window. Extra ones open in a new window (`0` = never). |
| `claudeTerminals.autoRegridOnClose` | `true` | Re-tile the rest when you close an agent. |
| `claudeTerminals.launchStaggerMs` | `300` | Delay between `claude` starts (avoids an OAuth refresh race). |
| `claudeTerminals.sound` | `on` | Play done / needs-input sounds (`on` / `off`). |
| `claudeTerminals.soundDone` | `default` | Done sound: `default` or a macOS system sound (`Glass`, `Ping`, …). |
| `claudeTerminals.soundNeedsInput` | `default` | Needs-input sound, with the same choices. |
| `claudeTerminals.notifyOnFinish` | `true` | Show OS banners. |
| `claudeTerminals.notifyOnlyWhenUnfocused` | `false` | Only show banners when the window isn't focused (sounds aren't affected). |
| `claudeTerminals.notifyMinSeconds` | `60` | Only alert (sound and banner) for turns at least this long (`0` = always). |
| `claudeTerminals.notifyCooldownMs` | `4000` | Minimum time between banners or sounds of the same kind from one terminal. |
| `claudeTerminals.diagnostics` | `false` | Log launch timing and agent detection to **Output → Agent Grid**. |

## Notes and limits

- The layout uses the editor-area tiling (`vscode.setEditorLayout`), so it's
  only as precise as editor groups allow. Terminals can't be pixel-positioned.
- If an agent is missing from Running, turn on `claudeTerminals.diagnostics`
  and check **Output → Agent Grid**.
- Proposed APIs can change between editor releases, and forks may lag behind.
  Only the bell fallback depends on one.
