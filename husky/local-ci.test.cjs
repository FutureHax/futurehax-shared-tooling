"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const SCRIPT = path.join(__dirname, "local-ci.sh");
const URL = "https://github.com/FutureHax/demo.git";

function setup({ act = "echo 'Job succeeded'", behind = false, docker = "exit 0" } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "local-ci-"));
  const bin = path.join(root, "bin");
  const origin = path.join(root, "origin.git");
  const repo = path.join(root, "repo");
  const stored = path.join(root, "variable");
  fs.mkdirSync(bin);
  // The real GitHub address resolves to a local bare repo.
  const config = path.join(root, "gitconfig");
  fs.writeFileSync(
    config,
    `[user]\n\tname = Test\n\temail = test@example.invalid\n[init]\n\tdefaultBranch = main\n[url "file://${origin}"]\n\tinsteadOf = ${URL}\n`,
  );
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: root,
    XDG_CACHE_HOME: path.join(root, "cache"),
    GIT_CONFIG_GLOBAL: config,
    GIT_CONFIG_SYSTEM: "/dev/null",
    LOCAL_CI_ACT: path.join(bin, "act"),
    ROOT: root,
  };
  const tool = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  tool("docker", docker);
  tool("act", `echo "$@" >> "$ROOT/act-args"; cat README.md >> "$ROOT/act-readme"\n${act}`);
  tool(
    "gh",
    `case "$1 $2" in
"auth token") echo t0ken ;;
"repo view") echo main ;;
"api repos/FutureHax/demo/actions/variables/SECRET_SCAN_MODE") echo block ;;
"api repos/FutureHax/demo/actions/variables/LOCAL_CI_PASSED")
  [ -s "$ROOT/variable" ] || { echo '{"message":"Not Found","status":"404"}'; exit 1; }
  cat "$ROOT/variable" ;;
"variable get") echo 'unknown command "get" for "gh variable"' >&2; exit 1 ;;
"variable set") cat > "$ROOT/variable" ;;
esac`,
  );
  const git = (cwd, ...args) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8", env });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git(root, "init", "-q", "--bare", origin);
  git(root, "init", "-q", repo);
  fs.mkdirSync(path.join(repo, ".github/workflows"), { recursive: true });
  for (const name of ["ci.yml", "doctor.yml"]) {
    fs.writeFileSync(path.join(repo, ".github/workflows", name), "on: pull_request\n");
  }
  fs.writeFileSync(path.join(repo, ".github/workflows/release.yml"), "on: push\n");
  fs.writeFileSync(path.join(repo, "README.md"), "committed\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "one");
  git(repo, "remote", "add", "origin", URL);
  git(repo, "push", "-q", "origin", "main");
  git(repo, "checkout", "-q", "-b", "feature");
  git(repo, "commit", "-q", "--allow-empty", "-m", "two");
  const sha = git(repo, "rev-parse", "HEAD");
  if (behind) {
    git(repo, "checkout", "-q", "main");
    git(repo, "commit", "-q", "--allow-empty", "-m", "newer main");
    git(repo, "push", "-q", "origin", "main");
    git(repo, "checkout", "-q", "feature");
  }
  const push = (vars = {}, line = `refs/heads/feature ${sha} refs/heads/feature ${"0".repeat(40)}\n`) =>
    // Git exports GIT_DIR to hooks, so the test does too.
    spawnSync("bash", [SCRIPT, "origin", URL], {
      cwd: repo, encoding: "utf8", input: line, env: { ...env, GIT_DIR: path.join(repo, ".git"), ...vars },
    });
  const read = (name) => (fs.existsSync(path.join(root, name)) ? fs.readFileSync(path.join(root, name), "utf8") : "");
  return { root, repo, stored, sha, push, read };
}

test("does nothing unless asked, in CI, or with Husky off", () => {
  const f = setup();
  for (const vars of [{}, { LOCAL_CI: "0" }, { LOCAL_CI: "1", CI: "true" }, { LOCAL_CI: "1", HUSKY: "0" }]) {
    const r = f.push(vars);
    assert.equal(r.status, 0, r.stderr);
  }
  assert.equal(f.read("act-args"), "");
});

test("rejects an unknown mode instead of silently skipping", () => {
  assert.equal(setup().push({ LOCAL_CI: "yes please" }).status, 1);
});

test("runs the PR checks only and records each pass for this commit", () => {
  const f = setup();
  const r = f.push({ LOCAL_CI: "1" });
  assert.equal(r.status, 0, r.stderr);
  const runs = f.read("act-args").trim().split("\n");
  assert.equal(runs.length, 2);
  assert.ok(runs.every((a) => a.startsWith("pull_request ")));
  assert.doesNotMatch(f.read("act-args"), /release\.yml/);
  assert.ok(runs.every((a) => a.includes("--var SECRET_SCAN_MODE=block")));
  assert.equal(f.read("variable"), `ci@${f.sha}\ndoctor@${f.sha}\n`);
});

test("never puts the token in the arguments", () => {
  const f = setup();
  f.push({ LOCAL_CI: "1" });
  assert.doesNotMatch(f.read("act-args"), /t0ken/);
});

test("tests the commit, not uncommitted changes", () => {
  const f = setup();
  fs.writeFileSync(path.join(f.repo, "README.md"), "dirty\n");
  f.push({ LOCAL_CI: "1" });
  assert.equal(f.read("act-readme"), "committed\ncommitted\n");
  assert.equal(fs.readFileSync(path.join(f.repo, "README.md"), "utf8"), "dirty\n");
});

test("a failed check blocks the push and records nothing", () => {
  const f = setup({ act: "echo '❌ Failure - lint'; exit 1" });
  const r = f.push({ LOCAL_CI: "1" });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /Failure - lint/);
  assert.equal(f.read("variable"), "");
});

test("check mode records nothing", () => {
  const f = setup();
  assert.equal(f.push({ LOCAL_CI: "check" }).status, 0);
  assert.notEqual(f.read("act-args"), "");
  assert.equal(f.read("variable"), "");
});

test("does not count a run that ran nothing or left out a platform", () => {
  for (const act of ["echo 'Could not find any stages to run'", "echo 'Job succeeded'; echo 'Skipping unsupported platform'"]) {
    const f = setup({ act });
    assert.equal(f.push({ LOCAL_CI: "1" }).status, 0);
    assert.equal(f.read("variable"), "");
  }
});

test("a branch behind main is checked but not recorded", () => {
  const f = setup({ behind: true });
  const r = f.push({ LOCAL_CI: "1" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /behind main/);
  assert.equal(f.read("variable"), "");
});

test("keeps recent results, drops junk and stays bounded", () => {
  const f = setup();
  const old = Array.from({ length: 60 }, (_, i) => `ci@${String(i).padStart(40, "0")}`);
  fs.writeFileSync(f.stored, ["junk", ...old].join("\n"));
  f.push({ LOCAL_CI: "1" });
  const lines = f.read("variable").trim().split("\n");
  assert.equal(lines.length, 40);
  assert.equal(lines[0], `ci@${f.sha}`);
  assert.ok(!lines.includes("junk"));
});

test("ignores tags and deletions", () => {
  const f = setup();
  const zero = "0".repeat(40);
  const r = f.push({ LOCAL_CI: "1" }, `refs/tags/v1 ${f.sha} refs/tags/v1 ${zero}\n(delete) ${zero} refs/heads/old ${f.sha}\n`);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(f.read("act-args"), "");
});

test("stops with a clear message when Docker is down", () => {
  const r = setup({ docker: "exit 1" }).push({ LOCAL_CI: "1" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Docker is not running/);
});

// scripts/already-tested.sh: skip on main what the pull request already passed.
function alreadyTested(change = {}, before = "parent") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "already-tested-"));
  const api = {
    "commits/merge": { parents: [{ sha: "parent" }], commit: { tree: { sha: "tree" } } },
    "commits/merge/pulls": [{ number: 7, merged_at: "2027-01-01", merge_commit_sha: "merge", head: { sha: "head" } }],
    "compare/parent...head": { behind_by: 0 },
    "commits/head": { commit: { tree: { sha: "tree" } } },
    "issues/7/events": [{ event: "labeled" }, { event: "merged" }],
    "actions/runs": {
      workflow_runs: [
        { path: ".github/workflows/ci.yml", created_at: "1", status: "completed", conclusion: "failure" },
        { path: ".github/workflows/ci.yml", created_at: "2", status: "completed", conclusion: "success" },
        { path: ".github/workflows/other.yml", created_at: "3", status: "completed", conclusion: "failure" },
      ],
    },
    ...change,
  };
  for (const [name, body] of Object.entries(api)) {
    if (body) fs.writeFileSync(path.join(root, name.replaceAll("/", "_")), JSON.stringify(body));
  }
  fs.writeFileSync(
    path.join(root, "gh"),
    `#!/bin/bash\nf="\${2#repos/FutureHax/demo/}"; f="\${f%%\\?*}"; f="${root}/\${f//\\//_}"\n[ -f "$f" ] || { echo '{"message":"Not Found"}'; exit 1; }\njq -r "$4" "$f"\n`,
    { mode: 0o755 },
  );
  const output = path.join(root, "output");
  const r = spawnSync("bash", [path.join(__dirname, "../scripts/already-tested.sh")], {
    encoding: "utf8",
    env: {
      PATH: `${root}:${process.env.PATH}`,
      GITHUB_REPOSITORY: "FutureHax/demo",
      GITHUB_SHA: "merge",
      BEFORE: before,
      WORKFLOW_REF: "FutureHax/demo/.github/workflows/ci.yml@refs/heads/main",
      GITHUB_OUTPUT: output,
    },
  });
  assert.equal(r.status, 0, r.stderr);
  return fs.readFileSync(output, "utf8").trim();
}

test("already-tested skips a merge whose exact code passed on its pull request", () => {
  assert.equal(alreadyTested(), "skip=true");
});

test("already-tested runs the tests for anything else", () => {
  const ci = (status, conclusion) => ({
    "actions/runs": { workflow_runs: [{ path: ".github/workflows/ci.yml", created_at: "1", status, conclusion }] },
  });
  const cases = {
    "direct push": { "commits/merge/pulls": [] },
    "branch behind main": { "compare/parent...head": { behind_by: 1 } },
    "different code": { "commits/head": { commit: { tree: { sha: "other" } } } },
    "base changed": { "issues/7/events": [{ event: "base_ref_changed" }] },
    "failed run": ci("completed", "failure"),
    "unfinished run": ci("in_progress", null),
    "no run": { "actions/runs": { workflow_runs: [] } },
  };
  for (const [name, change] of Object.entries(cases)) assert.equal(alreadyTested(change), "skip=false", name);
  assert.equal(alreadyTested({}, "older"), "skip=false", "several commits pushed");
  for (const name of ["commits/merge", "commits/merge/pulls", "compare/parent...head", "commits/head", "issues/7/events", "actions/runs"]) {
    assert.equal(alreadyTested({ [name]: null }), "skip=false", `failed lookup: ${name}`);
  }
});
