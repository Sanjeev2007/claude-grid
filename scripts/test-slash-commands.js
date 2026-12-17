#!/usr/bin/env node
"use strict";

// Tests for src/slashCommands.js.
//   node scripts/test-slash-commands.js          fixture tests (temp CLAUDE_CONFIG_DIR)
//   node scripts/test-slash-commands.js --real   print what this machine has

const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const modPath = path.join(__dirname, "..", "src", "slashCommands.js");

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

async function real() {
  const { listCommands } = require(modPath);
  const cwd = process.argv[3] || process.cwd();
  const t0 = Date.now();
  const list = await listCommands({ cwd, noCache: true });
  const ms = Date.now() - t0;
  const counts = {};
  for (const c of list) counts[c.source] = (counts[c.source] || 0) + 1;
  console.log(`claudeHome=${process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude")} cwd=${cwd}`);
  console.log(`total=${list.length} in ${ms}ms`, counts);
  for (const src of ["builtin", "user", "project", "plugin"]) {
    const items = list.filter((c) => c.source === src);
    console.log(`\n[${src}] ${items.length}`);
    for (const c of items.slice(0, 8)) console.log(`  /${c.name}${c.interactive ? " (interactive)" : ""} - ${c.description}`);
    if (src === "plugin") for (const c of items.slice(8)) console.log(`  /${c.name}`);
  }
}

async function fixtures() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "slashcmd-test-"));
  const home = path.join(tmp, "home");
  const proj = path.join(tmp, "proj");
  process.env.CLAUDE_CONFIG_DIR = home;
  const { listCommands, parseFrontmatter } = require(modPath);
  let passed = 0;
  const test = async (name, fn) => {
    await fn();
    passed++;
    console.log("ok -", name);
  };

  try {
    // --- user skills
    write(path.join(home, "skills/alpha/SKILL.md"), "---\nname: alpha\ndescription: \"Alpha: does a thing\"\n---\nbody\n");
    write(path.join(home, "skills/folded/SKILL.md"), "---\nname: folded\ndescription: >\n  First line\n  second line.\nother: x\n---\n");
    write(path.join(home, "skills/literal/SKILL.md"), "---\ndescription: |\n  Line one\n  Line two\n---\n");
    write(path.join(home, "skills/single/SKILL.md"), "---\ndescription: 'It''s quoted'\n---\n");
    write(path.join(home, "skills/long/SKILL.md"), `---\ndescription: ${"word ".repeat(80)}\n---\n`);
    write(path.join(home, "skills/nofm/SKILL.md"), "# No Frontmatter Heading\n\ntext\n");
    write(path.join(home, "skills/hidden/SKILL.md"), "---\ndescription: hidden\nuser-invocable: false\n---\n");
    write(path.join(home, "skills/broken/SKILL.md"), "---\ndescription: [unclosed\n: : :\n\u0000\n"); // no closing ---
    fs.mkdirSync(path.join(home, "skills/empty-dir"), { recursive: true });
    // symlinked skill
    write(path.join(tmp, "elsewhere/linked/SKILL.md"), "---\ndescription: via symlink\n---\n");
    fs.symlinkSync(path.join(tmp, "elsewhere/linked"), path.join(home, "skills/linked"));
    fs.symlinkSync(path.join(tmp, "nope"), path.join(home, "skills/dangling"));
    // synced claude.ai skill
    write(path.join(home, "skills/synced/bucket1/docx/SKILL.md"), "---\nname: docx\ndescription: Word docs\n---\n");

    // --- user commands, nested
    write(path.join(home, "commands/top.md"), "---\ndescription: Top command\n---\nDo it\n");
    write(path.join(home, "commands/firstline.md"), "Use the first line\nmore\n");
    write(path.join(home, "commands/git/commit.md"), "---\ndescription: Commit stuff\n---\n");
    write(path.join(home, "commands/git/deep/push.md"), "Push it\n");
    write(path.join(home, "commands/notes.txt"), "not a command\n");

    // --- plugins
    const plug = path.join(home, "plugins/cache/mkt/toolkit/1.0.0");
    write(path.join(plug, ".claude-plugin/plugin.json"), JSON.stringify({ name: "toolkit" }));
    write(path.join(plug, "skills/lint/SKILL.md"), "---\ndescription: Lint code\n---\n");
    write(path.join(plug, "commands/fmt.md"), "---\ndescription: Format\n---\n");
    const off = path.join(home, "plugins/cache/mkt/disabled/1.0.0");
    write(path.join(off, ".claude-plugin/plugin.json"), JSON.stringify({ name: "disabled" }));
    write(path.join(off, "skills/nope/SKILL.md"), "---\ndescription: nope\n---\n");
    write(
      path.join(home, "plugins/installed_plugins.json"),
      JSON.stringify({
        version: 2,
        plugins: {
          "toolkit@mkt": [{ scope: "user", installPath: plug, version: "1.0.0" }],
          "disabled@mkt": [{ scope: "user", installPath: off, version: "1.0.0" }],
          "missing@mkt": [{ scope: "user", installPath: path.join(tmp, "gone") }],
        },
      })
    );
    write(path.join(home, "plugins/synced/b1/manifest.json"), JSON.stringify({ plugins: [{ name: "design" }] }));
    write(path.join(home, "plugins/synced/b1/design/.claude-plugin/plugin.json"), JSON.stringify({ name: "design" }));
    write(path.join(home, "plugins/synced/b1/design/skills/critique/SKILL.md"), "---\ndescription: Critique\n---\n");
    write(
      path.join(home, "settings.json"),
      JSON.stringify({ enabledPlugins: { "toolkit@mkt": true, "disabled@mkt": false, "missing@mkt": true } })
    );

    // --- project overrides
    write(path.join(proj, ".claude/commands/top.md"), "---\ndescription: Project top\n---\n");
    write(path.join(proj, ".claude/skills/alpha/SKILL.md"), "---\ndescription: Project alpha\n---\n");
    write(path.join(proj, ".claude/commands/model.md"), "---\ndescription: Shadow builtin\n---\n");
    write(path.join(proj, ".claude/commands/only-here.md"), "Project only\n");

    const list = await listCommands({ cwd: proj, noCache: true });
    const get = (n) => list.find((c) => c.name === n);

    await test("shape", () => {
      for (const c of list) {
        assert.equal(typeof c.name, "string");
        assert.equal(typeof c.description, "string");
        assert.ok(["builtin", "user", "project", "plugin"].includes(c.source), c.source);
        assert.equal(typeof c.interactive, "boolean");
        assert.ok(!c.name.startsWith("/"));
      }
    });

    await test("sorted and unique", () => {
      const names = list.map((c) => c.name);
      assert.deepEqual(names, [...names].sort());
      assert.equal(new Set(names).size, names.length);
    });

    await test("user skills + frontmatter forms", () => {
      assert.equal(get("folded").description, "First line second line.");
      assert.equal(get("folded").source, "user");
      assert.equal(get("literal").description, "Line one Line two");
      assert.equal(get("single").description, "It's quoted");
      assert.equal(get("nofm").description, "No Frontmatter Heading");
      assert.equal(get("linked").description, "via symlink");
      assert.ok(get("long").description.length <= 120);
      assert.ok(get("long").description.endsWith("…"));
      assert.equal(get("anthropic-skills:docx").description, "Word docs");
    });

    await test("skipped: hidden, empty dir, dangling link, synced dir itself", () => {
      for (const n of ["hidden", "empty-dir", "dangling", "synced", "docx"]) assert.equal(get(n), undefined, n);
    });

    await test("malformed frontmatter does not throw and falls back", () => {
      const b = get("broken");
      assert.ok(b, "broken skill still listed");
      assert.equal(typeof b.description, "string");
      assert.equal(parseFrontmatter("no fm"), null);
      assert.deepEqual(parseFrontmatter("---\na: 1\n---\n").data, { a: "1" });
    });

    await test("nested user commands", () => {
      assert.equal(get("git:commit").description, "Commit stuff");
      assert.equal(get("git:deep:push").description, "Push it");
      assert.equal(get("firstline").description, "Use the first line");
      assert.equal(get("notes"), undefined);
    });

    await test("plugins: enabled only, named plugin:skill", () => {
      assert.equal(get("toolkit:lint").source, "plugin");
      assert.equal(get("toolkit:fmt").description, "Format");
      assert.equal(get("disabled:nope"), undefined);
      assert.equal(get("design:critique").source, "plugin");
    });

    await test("project overrides user and builtin", () => {
      assert.equal(get("top").source, "project");
      assert.equal(get("top").description, "Project top");
      assert.equal(get("alpha").source, "project");
      assert.equal(get("alpha").description, "Project alpha");
      assert.equal(get("model").source, "project");
      assert.equal(get("model").interactive, false);
      assert.equal(get("only-here").source, "project");
    });

    await test("builtins present with interactive flags", () => {
      for (const n of ["config", "resume", "theme", "mcp", "permissions", "hooks", "plugin", "memory", "login", "status"]) {
        assert.equal(get(n).source, "builtin", n);
        assert.equal(get(n).interactive, true, n);
      }
      assert.equal(get("clear").interactive, false);
      assert.equal(get("compact").interactive, false);
    });

    await test("no cwd: no project entries, user wins", async () => {
      const l = await listCommands({ noCache: true });
      assert.equal(l.find((c) => c.name === "top").source, "user");
      assert.equal(l.find((c) => c.name === "only-here"), undefined);
      assert.equal(l.find((c) => c.name === "model").source, "builtin");
    });

    await test("cache honoured, bypass with noCache", async () => {
      await listCommands({ cwd: proj });
      write(path.join(proj, ".claude/commands/fresh.md"), "Fresh\n");
      const cached = await listCommands({ cwd: proj });
      assert.equal(cached.find((c) => c.name === "fresh"), undefined);
      const fresh = await listCommands({ cwd: proj, noCache: true });
      assert.ok(fresh.find((c) => c.name === "fresh"));
      // returned arrays are copies
      fresh[0].name = "mutated";
      const again = await listCommands({ cwd: proj });
      assert.notEqual(again[0].name, "mutated");
    });

    await test("missing config dir entirely", async () => {
      process.env.CLAUDE_CONFIG_DIR = path.join(tmp, "does-not-exist");
      const l = await listCommands({ cwd: path.join(tmp, "nowhere"), noCache: true });
      assert.ok(l.length > 20);
      assert.ok(l.every((c) => c.source === "builtin"));
      process.env.CLAUDE_CONFIG_DIR = home;
    });

    console.log(`\n${passed} tests passed`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

(process.argv.includes("--real") ? real() : fixtures()).catch((e) => {
  console.error(e);
  process.exit(1);
});
