const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const fakeToken = "gh" + "p_" + "aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dF3hJ5";
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_|GITHUB_)/.test(k)));
const id = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "fh-ci-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...a) =>
    execFileSync("git", a, { cwd: dir, encoding: "utf8", env: { ...env, ...id, GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "init");
  const clean = git("rev-parse", "HEAD");
  writeFileSync(join(dir, "a.txt"), `token = "${fakeToken}"\n`);
  git("add", "-A");
  git("commit", "-q", "-m", "leak");
  const leak = git("rev-parse", "HEAD");
  git("commit", "-q", "--allow-empty", "-m", "after");
  const after = git("rev-parse", "HEAD");
  const run = (vars) => {
    const summary = join(dir, "summary.md");
    writeFileSync(summary, "");
    const r = spawnSync(join(__dirname, "ci.sh"), {
      cwd: dir,
      encoding: "utf8",
      env: { ...env, FH_SCAN_REPORT: join(dir, "r.json"), GITHUB_STEP_SUMMARY: summary, ...vars },
    });
    return { ...r, summary: readFileSync(summary, "utf8") };
  };
  return { clean, leak, after, run };
}

test("report mode warns, block mode fails, neither prints the secret", (t) => {
  const { clean, leak, run } = setup(t);
  const pr = { EVENT: "pull_request", PR_BASE: clean, PR_HEAD: leak };
  const report = run({ ...pr, MODE: "report" });
  assert.equal(report.status, 0, report.stdout + report.stderr);
  assert.match(report.stdout, /::warning::1 possible/);
  assert.match(report.summary, /github-pat \| `a\.txt`/);
  const block = run({ ...pr, MODE: "block" });
  assert.equal(block.status, 1);
  assert.ok(![report, block].some((r) => (r.stdout + r.stderr + r.summary).includes(fakeToken)));
});

test("a clean range passes in block mode", (t) => {
  const { leak, after, run } = setup(t);
  assert.equal(run({ EVENT: "push", PUSH_BEFORE: leak, HEAD_SHA: after, MODE: "block" }).status, 0);
});

test("a new branch or missing before commit scans all history", (t) => {
  const { after, run } = setup(t);
  assert.equal(run({ EVENT: "push", PUSH_BEFORE: "0".repeat(40), HEAD_SHA: after, MODE: "block" }).status, 1);
});

test("scanner failures and bad modes fail even in report mode", (t) => {
  const { leak, run } = setup(t);
  assert.notEqual(run({ EVENT: "pull_request", PR_BASE: "1".repeat(40), PR_HEAD: leak, MODE: "report" }).status, 0);
  assert.equal(run({ EVENT: "push", MODE: "off" }).status, 2);
});
