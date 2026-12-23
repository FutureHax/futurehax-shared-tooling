import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { convertRule, splitFrontmatter, syncRules } from "./sync-agent-rules.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "sync-agent-rules.mjs");
const FIXTURES = path.join(HERE, "fixtures", "sync-agent-rules");
const HEADER = (name) =>
  `# Generated from .cursor/rules/${name}.mdc by sync-agent-rules. Edit that file, then run the script again.`;

/** Copies a fixture set into `<tmp>/.cursor/rules` and returns the temp repo. */
function makeRepo(t, ...sets) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "sync-agent-rules-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  for (const set of sets) {
    fs.cpSync(path.join(FIXTURES, set), path.join(repo, ".cursor", "rules"), { recursive: true });
  }
  return repo;
}

function fixture(set, name) {
  return fs.readFileSync(path.join(FIXTURES, set, `${name}.mdc`), "utf8");
}

/** Every file under `dir` as { relativePath: content }. */
function snapshot(dir) {
  const files = {};
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = path.join(entry.parentPath, entry.name);
    files[path.relative(dir, full)] = fs.readFileSync(full, "utf8");
  }
  return files;
}

function cli(...args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
}

function frontmatterOf(output) {
  return splitFrontmatter(output).frontmatter;
}

test("maps a flow-array globs list to paths and drops alwaysApply", () => {
  const out = convertRule(fixture("module-template", "commit-scopes"), "commit-scopes");
  assert.deepEqual(frontmatterOf(out), [
    HEADER("commit-scopes"),
    "description: Conventional commit scopes for this Foundry template",
    "paths:",
    '  - "*.js"',
    '  - "*.mjs"',
    '  - "*.cjs"',
    '  - "*.json"',
    '  - "*.md"',
    '  - "*.yml"',
    '  - "*.yaml"',
  ]);
});

test("keeps brace patterns whole", () => {
  const out = convertRule(fixture("module-template", "feature-settings-gates"), "feature-settings-gates");
  assert.deepEqual(frontmatterOf(out).slice(2), [
    "paths:",
    '  - "foundry_vtt/**/*.{js,mjs,ts,mts,svelte}"',
    '  - "src/**/*.{js,mjs,ts,mts,svelte}"',
    '  - "docs/SPEC.md"',
  ]);
});

test("alwaysApply: true gets no paths, with or without globs", () => {
  for (const [set, name] of [
    ["module-template", "foundry-module-spec"],
    ["module-template", "mdc-tdd-workflow"],
    ["workspace", "mcp-proxy"],
  ]) {
    const lines = frontmatterOf(convertRule(fixture(set, name), name));
    assert.equal(lines.length, 2, name);
    assert.equal(lines[0], HEADER(name));
    assert.match(lines[1], /^description: /);
  }
});

test("a rule with neither globs nor alwaysApply: true gets no paths", () => {
  const lines = frontmatterOf(convertRule(fixture("workspace", "battlemap-tools"), "battlemap-tools"));
  assert.deepEqual(lines, [
    HEADER("battlemap-tools"),
    "description: Efficient, safe use of the `battlemap` server for dressing, editing, rendering, and saving maps",
  ]);
});

test("reads block-list globs and keeps a multi-line description as written", () => {
  const lines = frontmatterOf(convertRule(fixture("workspace", "mini-scale"), "mini-scale"));
  assert.deepEqual(lines, [
    HEADER("mini-scale"),
    "description: >-",
    "  Base size and figure height every mini must meet",
    "  before it is called done",
    "paths:",
    '  - "assets/minis/**/*.stl"',
    '  - "assets/minis/**/scale.json"',
  ]);
});

test("reads comma-separated and single-pattern globs", () => {
  const rule = (globs) => `---\nglobs: ${globs}\nalwaysApply: false\n---\nBody\n`;
  assert.deepEqual(frontmatterOf(convertRule(rule("src/**/*.{ts,tsx}, docs/*.md"), "x")).slice(1), [
    "paths:",
    '  - "src/**/*.{ts,tsx}"',
    '  - "docs/*.md"',
  ]);
  assert.deepEqual(frontmatterOf(convertRule(rule("'**/*.kt'"), "x")).slice(1), ["paths:", '  - "**/*.kt"']);
  assert.deepEqual(frontmatterOf(convertRule(rule(""), "x")).slice(1), []);
});

test("the body is copied byte for byte, Cursor-only lines included", () => {
  for (const set of ["module-template", "workspace"]) {
    for (const file of fs.readdirSync(path.join(FIXTURES, set))) {
      const name = file.replace(/\.mdc$/, "");
      const source = fixture(set, name);
      const out = convertRule(source, name);
      assert.equal(splitFrontmatter(out).body, splitFrontmatter(source).body, name);
    }
  }
  assert.match(
    convertRule(fixture("workspace", "mcp-proxy"), "mcp-proxy"),
    /`CallMcpTool` on the `user-mcpproxy` server/,
  );
});

test("a file without frontmatter becomes header plus the whole file", () => {
  const source = fixture("workspace", "plain-notes");
  assert.equal(convertRule(source, "plain-notes"), `---\n${HEADER("plain-notes")}\n---\n${source}`);
});

test("CRLF files keep CRLF line endings", () => {
  const source = "---\r\ndescription: Windows rule\r\nglobs: ['*.ps1']\r\n---\r\n\r\n# Body\r\n";
  assert.equal(
    convertRule(source, "win"),
    `---\r\n${HEADER("win")}\r\ndescription: Windows rule\r\npaths:\r\n  - "*.ps1"\r\n---\r\n\r\n# Body\r\n`,
  );
});

test("writes one .md per .mdc, is idempotent, and never touches .cursor", (t) => {
  const repo = makeRepo(t, "module-template", "workspace");
  const cursorBefore = snapshot(path.join(repo, ".cursor"));

  const first = syncRules({ repo });
  assert.equal(first.rules, 8);
  assert.deepEqual(
    first.changes.map((c) => c.action),
    Array(8).fill("create"),
  );
  const written = snapshot(path.join(repo, ".claude", "rules"));
  assert.deepEqual(
    Object.keys(written).sort(),
    Object.keys(cursorBefore)
      .map((file) => path.basename(file).replace(/\.mdc$/, ".md"))
      .sort(),
  );

  assert.deepEqual(syncRules({ repo }).changes, []);
  assert.deepEqual(snapshot(path.join(repo, ".claude", "rules")), written);
  assert.deepEqual(snapshot(path.join(repo, ".cursor")), cursorBefore);
});

test("--check exits 1 and writes nothing until the output is current", (t) => {
  const repo = makeRepo(t, "module-template");

  const missing = cli(repo, "--check");
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /missing: \.claude\/rules\/commit-scopes\.md/);
  assert.equal(fs.existsSync(path.join(repo, ".claude")), false);

  const write = cli(repo);
  assert.equal(write.status, 0);
  assert.match(write.stdout, /created \.claude\/rules\/commit-scopes\.md/);
  assert.match(write.stdout, /4 file\(s\) changed \(4 Cursor rule\(s\)\)/);
  assert.equal(cli(repo, "--check").status, 0);

  fs.appendFileSync(path.join(repo, ".cursor", "rules", "commit-scopes.mdc"), "\n- One more rule.\n");
  const stale = cli(repo, "--check");
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /out of date: \.claude\/rules\/commit-scopes\.md/);

  assert.equal(cli(repo, "--quiet").stdout, "");
  assert.equal(cli(repo, "--check").status, 0);
});

test("removes generated files whose Cursor rule is gone and keeps hand-written ones", (t) => {
  const repo = makeRepo(t, "module-template");
  syncRules({ repo });
  const rules = path.join(repo, ".claude", "rules");
  fs.writeFileSync(path.join(rules, "my-own.md"), "# Mine\n");
  fs.rmSync(path.join(repo, ".cursor", "rules", "commit-scopes.mdc"));

  assert.deepEqual(syncRules({ repo, check: true }).changes, [
    { action: "delete", file: path.join(".claude", "rules", "commit-scopes.md") },
  ]);
  assert.equal(cli(repo, "--check").status, 1);
  syncRules({ repo });
  assert.equal(fs.existsSync(path.join(rules, "commit-scopes.md")), false);
  assert.equal(fs.readFileSync(path.join(rules, "my-own.md"), "utf8"), "# Mine\n");
});

test("a hand-written file with a rule's name is skipped unless --force", (t) => {
  const repo = makeRepo(t, "workspace");
  const target = path.join(repo, ".claude", "rules", "mini-scale.md");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, "# Mini scale\n\nWritten by hand.\n");

  const run = cli(repo);
  assert.equal(run.status, 0);
  assert.match(run.stderr, /skipped \.claude\/rules\/mini-scale\.md: hand-written file/);
  assert.equal(fs.readFileSync(target, "utf8"), "# Mini scale\n\nWritten by hand.\n");
  assert.equal(cli(repo, "--check").status, 0);

  assert.equal(cli(repo, "--force").status, 0);
  assert.match(fs.readFileSync(target, "utf8"), /^---\n# Generated from \.cursor\/rules\/mini-scale\.mdc/);
});

test("refuses to write when .claude/rules resolves into .cursor", (t) => {
  const repo = makeRepo(t, "module-template");
  const cursorBefore = snapshot(path.join(repo, ".cursor"));
  fs.mkdirSync(path.join(repo, ".claude"));
  fs.symlinkSync(path.join(repo, ".cursor", "rules"), path.join(repo, ".claude", "rules"));

  assert.throws(() => syncRules({ repo }), /Refusing to write under \.cursor/);
  assert.deepEqual(snapshot(path.join(repo, ".cursor")), cursorBefore);
});

test("refuses to write through a dangling symlink that points into .cursor", (t) => {
  const repo = makeRepo(t, "module-template");
  const cursorBefore = snapshot(path.join(repo, ".cursor"));
  const [name] = Object.keys(cursorBefore).map((file) => path.basename(file, ".mdc"));
  fs.mkdirSync(path.join(repo, ".claude", "rules"), { recursive: true });
  fs.symlinkSync(path.join(repo, ".cursor", "planted.md"), path.join(repo, ".claude", "rules", `${name}.md`));

  assert.throws(() => syncRules({ repo }), /Refusing to write under \.cursor/);
  assert.deepEqual(snapshot(path.join(repo, ".cursor")), cursorBefore);
});

test("refuses to write when .claude/rules is a dangling symlink into .cursor", (t) => {
  const repo = makeRepo(t, "module-template");
  const cursorBefore = snapshot(path.join(repo, ".cursor"));
  fs.mkdirSync(path.join(repo, ".claude"));
  fs.symlinkSync(path.join(repo, ".cursor", "not-there"), path.join(repo, ".claude", "rules"));

  assert.throws(() => syncRules({ repo }), /Refusing to write under \.cursor/);
  assert.deepEqual(snapshot(path.join(repo, ".cursor")), cursorBefore);
});

test("reads rules that are symlinks to files, and ignores dangling ones", (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "sync-agent-rules-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const rules = path.join(repo, ".cursor", "rules");
  const baseline = path.join(repo, "baseline");
  fs.mkdirSync(rules, { recursive: true });
  fs.mkdirSync(baseline);
  fs.writeFileSync(path.join(baseline, "linked.mdc"), "---\ndescription: Linked\nalwaysApply: true\n---\nBody\n");
  fs.symlinkSync(path.join(baseline, "linked.mdc"), path.join(rules, "linked.mdc"));
  fs.symlinkSync(path.join(baseline, "gone.mdc"), path.join(rules, "gone.mdc"));

  const { changes, rules: count } = syncRules({ repo });
  assert.equal(count, 1);
  assert.deepEqual(changes, [{ action: "create", file: path.join(".claude", "rules", "linked.md") }]);
  assert.equal(
    fs.readFileSync(path.join(repo, ".claude", "rules", "linked.md"), "utf8"),
    `---\n${HEADER("linked")}\ndescription: Linked\n---\nBody\n`,
  );
  assert.equal(fs.readFileSync(path.join(baseline, "linked.mdc"), "utf8").startsWith("---\ndescription: Linked"), true);
});

test("reads a flow-array globs list that spans several lines", () => {
  const source = '---\nglobs: [\n  "src/**/*.ts", # sources\n  "tests/**/*.ts"\n]\nalwaysApply: false\n---\nBody\n';
  assert.equal(
    convertRule(source, "multi"),
    `---\n${HEADER("multi")}\npaths:\n  - "src/**/*.ts"\n  - "tests/**/*.ts"\n---\nBody\n`,
  );
});

test("a multi-line flow array keeps patterns that contain brackets", () => {
  const source = '---\nglobs: [\n  "src/[a-z]*.ts",\n  src/{a,b}/[0-9].ts\n] # done\nalwaysApply: false\n---\nBody\n';
  assert.equal(
    convertRule(source, "brackets"),
    `---\n${HEADER("brackets")}\npaths:\n  - "src/[a-z]*.ts"\n  - "src/{a,b}/[0-9].ts"\n---\nBody\n`,
  );
  const unclosed = '---\nglobs: [\n  "src/[a-z]*.ts"\n---\nBody\n';
  assert.equal(
    convertRule(unclosed, "unclosed"),
    `---\n${HEADER("unclosed")}\npaths:\n  - "src/[a-z]*.ts"\n---\nBody\n`,
  );
});

test("refuses a dangling relative link reached through a symlinked parent", (t) => {
  const repo = makeRepo(t, "module-template");
  const cursorBefore = snapshot(path.join(repo, ".cursor"));
  const [name] = Object.keys(cursorBefore).map((file) => path.basename(file, ".mdc"));
  // .claude/rules -> .cursor/staging/deep, so `../../planted.md` lands in .cursor
  // although the lexical path `.claude/rules/../../planted.md` does not.
  const deep = path.join(repo, ".cursor", "staging", "deep");
  fs.mkdirSync(deep, { recursive: true });
  fs.symlinkSync(path.join("..", "..", "planted.md"), path.join(deep, `${name}.md`));
  fs.mkdirSync(path.join(repo, ".claude"));
  fs.symlinkSync(deep, path.join(repo, ".claude", "rules"));

  assert.throws(() => syncRules({ repo }), /Refusing to write under \.cursor/);
  assert.equal(fs.existsSync(path.join(repo, ".cursor", "planted.md")), false);
});

test("ignores YAML comments after alwaysApply and globs values", () => {
  const always = "---\nglobs: src/**/*.ts\nalwaysApply: true # every session\n---\nBody\n";
  assert.equal(convertRule(always, "always"), `---\n${HEADER("always")}\n---\nBody\n`);

  const flow = '---\nglobs: ["a/*.ts", "b/#keep.ts"] # two\nalwaysApply: false # scoped\n---\nBody\n';
  assert.equal(
    convertRule(flow, "flow"),
    `---\n${HEADER("flow")}\npaths:\n  - "a/*.ts"\n  - "b/#keep.ts"\n---\nBody\n`,
  );

  const block = "---\nglobs: # list follows\n  - a/*.ts # first\n  - b#c.ts\n---\nBody\n";
  assert.equal(convertRule(block, "block"), `---\n${HEADER("block")}\npaths:\n  - "a/*.ts"\n  - "b#c.ts"\n---\nBody\n`);
});

test("a repo without .cursor/rules is in sync, and bad arguments exit 2", (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "sync-agent-rules-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  assert.equal(cli(repo, "--check").status, 0);
  assert.equal(fs.existsSync(path.join(repo, ".claude")), false);
  assert.equal(cli(repo, "--nope").status, 2);
  assert.equal(cli(path.join(repo, "missing")).status, 2);
});
