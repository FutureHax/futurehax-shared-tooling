const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { dirname, join } = require("node:path");

const SCAN = join(__dirname, "scan.sh");
// Built at run time so this file never contains something that looks like a secret.
const fakeToken = "gh" + "p_" + "aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dF3hJ5";
const fakePw = "Tr0ub" + "adorX9";

// Drop GIT_* so the tests never touch the repo whose hook is running them.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
const gitEnv = {
  ...env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

function repo(t, files) {
  const dir = mkdtempSync(join(tmpdir(), "fh-scan-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8", env: gitEnv }).trim();
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "init");
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  git("add", "-A");
  return { dir, git };
}
const scan = (dir, args, extra = {}) =>
  spawnSync(SCAN, args, { cwd: dir, encoding: "utf8", env: { ...env, ...extra } });

const caught = {
  "GitHub token": `token = "${fakeToken}"\n`,
  "sudo password": `ssh host "echo ${fakePw} | sudo -S systemctl restart x"\n`,
  "sshpass password": `sshpass -p '${fakePw}' ssh host\n`,
  "URL credentials": `DATABASE_URL=postgres://admin:${fakePw}@db.internal.net/app\n`,
  "literal password": `ADMIN_PASSWORD=${fakePw}\n`,
};
for (const [name, text] of Object.entries(caught)) {
  test(`blocks a staged ${name} and redacts it`, (t) => {
    const r = scan(repo(t, { "a.txt": text }).dir, ["staged"]);
    const out = r.stdout + r.stderr;
    assert.equal(r.status, 3, out);
    assert.ok(!out.includes(fakePw) && !out.includes(fakeToken), "output must be redacted");
  });
}

test("passes placeholders and variable references", (t) => {
  const { dir } = repo(t, {
    "a.env": [
      "ADMIN_PASSWORD=your-password-here",
      "DB_PASSWORD=${DB_PASSWORD}",
      "DATABASE_URL=postgres://postgres:postgres@localhost:5432/app",
      'echo "$SUDO_PW" | sudo -S true',
      "const PASSWORD = process.env.PASSWORD;",
      "    PGPASSWORD: input.password,",
      "POSTGRES_PASSWORD: postgres",
      "      CSC_KEY_PASSWORD:",
      "        description: 'Password for CSC_LINK'",
      "STREAM_PASSWORD=",
      "FEED_NEXT_LINE=abcdefgh1234",
      '{ discordId: "278341234567890123" }',
      "",
    ].join("\n"),
  });
  const r = scan(dir, ["staged"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test("relaxes generic keys in pack sources but still catches provider tokens", (t) => {
  const id = `{"api_key": "${"x9Kq2LmZ7vRt4WbN8sYc" + "1HdF6gJp"}"}\n`;
  const pack = "foundry_vtt/packs/_source/a.json";
  assert.equal(scan(repo(t, { [pack]: id }).dir, ["staged"]).status, 0);
  assert.equal(scan(repo(t, { "src/a.json": id }).dir, ["staged"]).status, 3);
  assert.equal(scan(repo(t, { [pack]: `{"t":"${fakeToken}"}\n` }).dir, ["staged"]).status, 3);
});

test("range and history find committed secrets", (t) => {
  const { dir, git } = repo(t, { "a.txt": caught["GitHub token"] });
  const base = git("rev-parse", "HEAD");
  git("commit", "-q", "-m", "leak");
  git("rm", "-q", "a.txt");
  git("commit", "-q", "-m", "remove");
  assert.equal(scan(dir, ["range", base, "HEAD"]).status, 3);
  assert.equal(scan(dir, ["range", "HEAD~1", "HEAD"]).status, 0);
  assert.equal(scan(dir, ["history"]).status, 3);
});

test("fails loudly when it cannot scan", (t) => {
  const { dir } = repo(t, {});
  assert.equal(scan(dir, ["range", "0123456789012345678901234567890123456789", "HEAD"]).status, 2);
  writeFileSync(join(dir, "empty.toml"), "[allowlist]\npaths = ['''dist/''']\n");
  const r = scan(dir, ["staged"], { FH_GITLEAKS_CONFIG: join(dir, "empty.toml") });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /no rules/);
});

test("a scan that git aborts is a failure, not clean", (t) => {
  const { dir, git } = repo(t, { "a.txt": `token = "${fakeToken}"\n` });
  git("commit", "-q", "-m", "leak");
  const blob = git("rev-parse", "HEAD:a.txt");
  rmSync(join(dir, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
  const r = scan(dir, ["history"]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /did not finish/);
});

test("a real value that only contains a placeholder word is still caught", (t) => {
  const pw = "My" + "Secret" + "9xQ2vK";
  for (const line of [
    `ADMIN_PASSWORD=${pw}`,
    `ADMIN_PASSWORD=Test${pw}`,
    `DATABASE_URL=postgres://user:your${pw}@db.internal.net/app`,
  ]) {
    assert.equal(scan(repo(t, { "a.env": `${line}\n` }).dir, ["staged"]).status, 3, line);
  }
  // Joined at run time so this file does not itself hold a line the scanner reports.
  const placeholders = ["A_PASSWORD=password123", "B_PASSWORD=test1234", "C_PASSWORD=changeme-please", ""].join("\n");
  assert.equal(scan(repo(t, { "a.env": placeholders }).dir, ["staged"]).status, 0);
});
