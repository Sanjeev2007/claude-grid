"use strict";

// Lists the slash commands a Claude Code CLI session would accept, for the
// reader tile's `/` autocomplete. Plain Node, no vscode import, no deps.
//
// Sources (see docs/reader-protocol.md for the Command shape):
//   builtin  hardcoded list below (taken from the Claude Code 2.1.x registry)
//   user     <claudeHome>/skills/<name>/SKILL.md, <claudeHome>/commands/**/*.md,
//            <claudeHome>/skills/synced/<bucket>/<name>/SKILL.md (claude.ai
//            synced skills, named `anthropic-skills:<name>`)
//   project  <cwd>/.claude/skills/<name>/SKILL.md, <cwd>/.claude/commands/**/*.md
//   plugin   enabled plugins from <claudeHome>/plugins/installed_plugins.json
//            (+ settings.json enabledPlugins) and claude.ai synced plugins in
//            <claudeHome>/plugins/synced/<bucket>/<plugin>/; named `plugin:skill`
//
// claudeHome is $CLAUDE_CONFIG_DIR or ~/.claude.

const fs = require("fs");
const os = require("os");
const path = require("path");

const MAX_DESC = 120;
const CACHE_MS = 30 * 1000;
const PRIORITY = { project: 4, user: 3, plugin: 2, builtin: 1 };

// interactive: true = opens an arrow-key picker / dialog in the TUI, so the
// extension should reveal the terminal. "?" comments mark judgment calls.
const BUILTINS = [
  ["add-dir", "Add a new working directory", false],
  ["advisor", "Let Claude consult a stronger model at key moments", true], // ?
  ["artifacts", "Browse your published and shared artifacts", true],
  ["autocompact", "Set how full the context gets before auto-summarizing", true], // ?
  ["background", "Send this session to the background and free the terminal", false],
  ["branch", "Create a branch of the current conversation at this point", false],
  ["btw", "Ask a quick side question without interrupting the main conversation", false],
  ["bug", "Report a bug or share your conversation", true],
  ["clear", "Start a new session with empty context", false],
  ["color", "Set the prompt bar color for this session", true], // ?
  ["compact", "Free up context by summarizing the conversation so far", false],
  ["config", "Open settings", true],
  ["context", "Visualize current context usage as a colored grid", false],
  ["copy", "Copy Claude's last response to clipboard", false],
  ["cost", "Show session cost, plan usage, and activity stats", true], // alias of usage
  ["doctor", "Diagnose and verify your Claude Code installation", false],
  ["effort", "Set effort level for model usage", true], // ? picker when no arg
  ["exit", "Exit the REPL", false],
  ["export", "Export the current conversation to a file or clipboard", true],
  ["feedback", "Send feedback to Anthropic or report a bug", true],
  ["fork", "Copy this conversation into a new background session", false],
  ["goal", "Set a goal Claude checks before stopping", false],
  ["help", "Show help and available commands", true], // ? scrollable panel
  ["hooks", "View hook configurations for tool events", true],
  ["ide", "Manage IDE integrations and show status", true],
  ["init", "Initialize a CLAUDE.md file with codebase documentation", false],
  ["insights", "Generate a report analyzing your Claude Code sessions", false],
  ["install-github-app", "Set up Claude GitHub Actions for a repository", true],
  ["keybindings", "Open your keyboard shortcuts file", false],
  ["login", "Sign in with your Anthropic account", true],
  ["logout", "Sign out from your Anthropic account", false],
  ["loops", "List, create, and delete loops", true],
  ["mcp", "Manage MCP servers", true],
  ["memory", "Edit CLAUDE.md files and memory settings", true],
  ["model", "Set the AI model for Claude Code", true],
  ["output-style", "List output styles or switch to one", true],
  ["permissions", "Manage allow and deny tool permission rules", true],
  ["plan", "Enable plan mode or view the current session plan", false],
  ["plugin", "Manage Claude Code plugins", true],
  ["privacy-settings", "View and update your privacy settings", true],
  ["recap", "Generate a one-line session recap now", false],
  ["release-notes", "View release notes", true], // ?
  ["reload-plugins", "Activate pending plugin changes in the current session", false],
  ["reload-skills", "Pick up skills added or changed on disk during this session", false],
  ["remote-control", "Control this session from your phone or claude.ai/code", false],
  ["rename", "Rename the current conversation", false],
  ["resume", "Resume a previous conversation", true],
  ["rewind", "Restore the code and/or conversation to a previous point", true],
  ["sandbox", "Configure sandboxed bash execution", true], // ?
  ["security-review", "Complete a security review of the pending changes on the current branch", false],
  ["skills", "List available skills", true], // ?
  ["status", "Show Claude Code status: version, model, account, connectivity", true],
  ["statusline", "Set up Claude Code's status line UI", false],
  ["tasks", "View and manage everything running in the background", true],
  ["teleport", "Send this session to the cloud, or resume one from claude.ai", true], // ?
  ["terminal-setup", "Install Shift+Enter key binding for newlines", false],
  ["theme", "Change the theme", true],
  ["ultraplan", "A cloud session drafts a plan you can edit and approve", false],
  ["ultrareview", "Deep multi-agent code review in the cloud", false],
  ["upgrade", "Upgrade to Max for higher rate limits and more Opus", false],
  ["usage", "Show session cost, plan usage, and activity stats", true],
  ["version", "Show this session's version", false],
  ["workflows", "Browse running and completed workflows", true],
  // Bundled skills that ship with the CLI.
  ["claude-api", "Reference for the Claude API / Anthropic SDK", false],
  ["code-review", "Review the current diff or a PR for correctness bugs", false],
  ["fewer-permission-prompts", "Add an allowlist for common read-only tool calls", false],
  ["loop", "Run a prompt or slash command on a recurring interval", false],
  ["run", "Launch and drive this project's app to see a change working", false],
  ["schedule", "Create, update, list, or run scheduled cloud agents", false],
  ["simplify", "Review changed code for reuse, simplification and efficiency", false],
].map(([name, description, interactive]) => ({ name, description, source: "builtin", interactive }));

function claudeHome() {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
}

// ---------- small fs helpers (never throw) ----------

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function readJson(file) {
  const t = readText(file);
  if (t == null) return null;
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
}

function listDir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

// Follows symlinks.
function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

// ---------- frontmatter ----------

function unquote(v) {
  v = v.trim();
  if (v.length >= 2 && ((v[0] === '"' && v[v.length - 1] === '"') || (v[0] === "'" && v[v.length - 1] === "'"))) {
    const inner = v.slice(1, -1);
    if (v[0] === "'") return inner.replace(/''/g, "'");
    return inner.replace(/\\(["\\nt])/g, (_, c) => (c === "n" ? "\n" : c === "t" ? "\t" : c));
  }
  // Strip a trailing comment on plain scalars.
  return v.replace(/\s+#.*$/, "");
}

/**
 * Minimal YAML-ish frontmatter parser: top-level `key: value` pairs, quoted
 * scalars, block scalars (`>` / `|`, with -/+ chomping), and plain multi-line
 * continuation. Nested maps/lists are skipped. Returns { data, body } or null
 * when there is no frontmatter block; throws only on non-string input.
 */
function parseFrontmatter(text) {
  text = String(text).replace(/^\uFEFF/, "");
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return null;
  const lines = m[1].split(/\r?\n/);
  const data = {};
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const km = /^([A-Za-z0-9_-]+)[ \t]*:(.*)$/.exec(line);
    if (!km) continue;
    const key = km[1];
    let raw = km[2].trim();
    const block = /^([>|])[+-]?\d*$/.exec(raw);
    if (block) {
      const parts = [];
      while (i + 1 < lines.length && (/^\s/.test(lines[i + 1]) || lines[i + 1] === "")) {
        parts.push(lines[++i].trim());
      }
      data[key] = block[1] === ">" ? foldLines(parts) : parts.join("\n").trim();
      continue;
    }
    // Multi-line quoted or plain scalar: gather indented continuation lines.
    const cont = [];
    while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1]) && !/^\s*-\s/.test(lines[i + 1])) {
      cont.push(lines[++i].trim());
    }
    if (cont.length) raw = [raw, ...cont].join(" ");
    data[key] = raw === "" ? "" : unquote(raw);
  }
  return { data, body: text.slice(m[0].length) };
}

function foldLines(parts) {
  let out = "";
  for (const p of parts) {
    if (p === "") out += "\n";
    else out += (out && !out.endsWith("\n") ? " " : "") + p;
  }
  return out.trim();
}

function firstLine(body) {
  for (let l of String(body || "").split(/\r?\n/)) {
    l = l.replace(/^#+\s*/, "").trim();
    if (l && !l.startsWith("<!--")) return l;
  }
  return "";
}

function truncate(s) {
  s = String(s || "").replace(/\s+/g, " ").trim();
  if (s.length <= MAX_DESC) return s;
  return s.slice(0, MAX_DESC - 1).replace(/\s+\S*$/, "") + "\u2026";
}

function isTruthy(v) {
  return v === true || /^(true|yes|on)$/i.test(String(v == null ? "" : v).trim());
}
function isFalsy(v) {
  return v === false || /^(false|no|off)$/i.test(String(v == null ? "" : v).trim());
}

// ---------- readers ----------

// One skill dir -> command, or null. Name is the directory name (that's what the
// CLI matches on), optionally prefixed.
function readSkill(dir, dirName, prefix, source) {
  const text = readText(path.join(dir, "SKILL.md"));
  if (text == null) return null;
  let fm;
  try {
    fm = parseFrontmatter(text);
  } catch {
    return null;
  }
  const data = (fm && fm.data) || {};
  if (isFalsy(data["user-invocable"])) return null;
  const desc = data.description || (fm ? firstLine(fm.body) : firstLine(text));
  return mk((prefix ? prefix + ":" : "") + dirName, desc, source);
}

function readSkillsDir(root, prefix, source, out, skipNames) {
  for (const ent of listDir(root)) {
    if (ent.name.startsWith(".")) continue;
    if (skipNames && skipNames.has(ent.name)) continue;
    const dir = path.join(root, ent.name);
    if (!isDir(dir)) continue;
    const cmd = readSkill(dir, ent.name, prefix, source);
    if (cmd) out.push(cmd);
  }
}

// commands/**/*.md; subfolders become `ns:name`.
function readCommandsDir(root, prefix, source, out) {
  const walk = (dir, ns, depth) => {
    if (depth > 6) return;
    for (const ent of listDir(dir)) {
      if (ent.name.startsWith(".")) continue;
      const p = path.join(dir, ent.name);
      if (isDir(p)) {
        walk(p, ns.concat(ent.name), depth + 1);
      } else if (/\.md$/i.test(ent.name) && isFile(p)) {
        const text = readText(p);
        if (text == null) continue;
        let fm;
        try {
          fm = parseFrontmatter(text);
        } catch {
          continue;
        }
        const data = (fm && fm.data) || {};
        const desc = data.description || firstLine(fm ? fm.body : text);
        const base = ent.name.replace(/\.md$/i, "");
        const name = [prefix, ...ns, base].filter(Boolean).join(":");
        out.push(mk(name, desc, source));
      }
    }
  };
  walk(root, [], 0);
}

function mk(name, description, source) {
  return { name, description: truncate(description), source, interactive: false };
}

// A plugin root: .claude-plugin/plugin.json gives the name; skills/ and
// commands/ (or custom paths in plugin.json) hold the entries.
function readPlugin(root, fallbackName, out) {
  const manifest = readJson(path.join(root, ".claude-plugin", "plugin.json")) || readJson(path.join(root, "plugin.json")) || {};
  const name = typeof manifest.name === "string" && manifest.name ? manifest.name : fallbackName;
  const asList = (v) => (Array.isArray(v) ? v : typeof v === "string" ? [v] : []);
  const skillDirs = ["skills", ...asList(manifest.skills)];
  const cmdDirs = ["commands", ...asList(manifest.commands)];
  const seen = new Set();
  for (const rel of skillDirs) {
    const d = path.resolve(root, rel);
    if (seen.has(d)) continue;
    seen.add(d);
    if (isFile(path.join(d, "SKILL.md"))) {
      const c = readSkill(d, path.basename(d), name, "plugin");
      if (c) out.push(c);
    } else {
      readSkillsDir(d, name, "plugin", out);
    }
  }
  for (const rel of cmdDirs) {
    const d = path.resolve(root, rel);
    if (seen.has(d)) continue;
    seen.add(d);
    if (/\.md$/i.test(d) && isFile(d)) {
      const tmp = [];
      readCommandsDir(path.dirname(d), name, "plugin", tmp);
      const want = name + ":" + path.basename(d).replace(/\.md$/i, "");
      out.push(...tmp.filter((c) => c.name === want));
    } else {
      readCommandsDir(d, name, "plugin", out);
    }
  }
}

function enabledPluginMap(home, cwd) {
  // Later files win: user < project < project local.
  const files = [path.join(home, "settings.json")];
  if (cwd) files.push(path.join(cwd, ".claude", "settings.json"), path.join(cwd, ".claude", "settings.local.json"));
  const map = {};
  let any = false;
  for (const f of files) {
    const s = readJson(f);
    if (s && s.enabledPlugins && typeof s.enabledPlugins === "object") {
      any = true;
      Object.assign(map, s.enabledPlugins);
    }
  }
  return any ? map : null;
}

function userSettings(home) {
  return readJson(path.join(home, "settings.json")) || {};
}

function readInstalledPlugins(home, cwd, out) {
  const installed = readJson(path.join(home, "plugins", "installed_plugins.json"));
  if (!installed || typeof installed !== "object") return;
  const plugins = installed.plugins && typeof installed.plugins === "object" ? installed.plugins : installed;
  const enabled = enabledPluginMap(home, cwd);
  for (const [id, entry] of Object.entries(plugins)) {
    if (id === "version") continue;
    // Absent from enabledPlugins means not enabled (CLI behaviour for v2 installs).
    if (enabled && !isTruthy(enabled[id])) continue;
    const installs = Array.isArray(entry) ? entry : entry && typeof entry === "object" ? [entry] : [];
    // Prefer a project-scoped install matching cwd, else user scope, else first.
    const pick =
      installs.find((x) => x && x.projectPath && cwd && path.resolve(x.projectPath) === path.resolve(cwd)) ||
      installs.find((x) => x && (!x.scope || x.scope === "user")) ||
      installs[0];
    if (!pick || !pick.installPath || !isDir(pick.installPath)) continue;
    readPlugin(pick.installPath, id.split("@")[0], out);
  }
}

function readSyncedPlugins(home, out) {
  if (isFalsy(userSettings(home).syncClaudeAiPlugins)) return;
  const root = path.join(home, "plugins", "synced");
  for (const bucket of listDir(root)) {
    if (bucket.name.startsWith(".")) continue;
    const bdir = path.join(root, bucket.name);
    if (!isDir(bdir)) continue;
    const manifest = readJson(path.join(bdir, "manifest.json"));
    const names = manifest && Array.isArray(manifest.plugins)
      ? manifest.plugins.map((p) => p && p.name).filter(Boolean)
      : listDir(bdir).filter((e) => !e.name.startsWith(".") && isDir(path.join(bdir, e.name))).map((e) => e.name);
    for (const n of names) {
      const pdir = path.join(bdir, n);
      if (isDir(pdir)) readPlugin(pdir, n, out);
    }
  }
}

function readSyncedSkills(home, out) {
  if (isFalsy(userSettings(home).syncClaudeAiSkills)) return;
  const root = path.join(home, "skills", "synced");
  for (const bucket of listDir(root)) {
    if (bucket.name.startsWith(".")) continue;
    const bdir = path.join(root, bucket.name);
    if (isDir(bdir)) readSkillsDir(bdir, "anthropic-skills", "user", out);
  }
}

// ---------- assembly ----------

function collect(cwd) {
  const home = claudeHome();
  const all = [];
  const push = (fn) => {
    try {
      fn();
    } catch {
      /* one bad source must not kill the list */
    }
  };

  push(() => all.push(...BUILTINS.map((c) => ({ ...c }))));
  push(() => readInstalledPlugins(home, cwd, all));
  push(() => readSyncedPlugins(home, all));
  push(() => readSkillsDir(path.join(home, "skills"), "", "user", all, new Set(["synced"])));
  push(() => readSyncedSkills(home, all));
  push(() => readCommandsDir(path.join(home, "commands"), "", "user", all));
  if (cwd) {
    push(() => readSkillsDir(path.join(cwd, ".claude", "skills"), "", "project", all));
    push(() => readCommandsDir(path.join(cwd, ".claude", "commands"), "", "project", all));
  }

  const byName = new Map();
  for (const c of all) {
    if (!c || !c.name) continue;
    const prev = byName.get(c.name);
    if (!prev || PRIORITY[c.source] > PRIORITY[prev.source]) byName.set(c.name, c);
  }
  // A user/project command that shadows a built-in is plain text (interactive: false).
  const list = [...byName.values()];
  list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return list;
}

const cache = new Map(); // key -> { at, list }

/**
 * @param {{ cwd?: string, noCache?: boolean }} [opts]
 * @returns {Promise<Array<{name:string, description:string, source:"builtin"|"user"|"project"|"plugin", interactive:boolean}>>}
 */
async function listCommands(opts = {}) {
  const cwd = opts.cwd ? path.resolve(opts.cwd) : "";
  const key = claudeHome() + "\0" + cwd;
  const hit = cache.get(key);
  if (!opts.noCache && hit && Date.now() - hit.at < CACHE_MS) return hit.list.map((c) => ({ ...c }));
  let list;
  try {
    list = collect(cwd);
  } catch {
    list = BUILTINS.map((c) => ({ ...c }));
  }
  cache.set(key, { at: Date.now(), list });
  return list.map((c) => ({ ...c }));
}

function clearCache() {
  cache.clear();
}

module.exports = { listCommands, clearCache, parseFrontmatter, BUILTINS };
