"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const SCRIPT = path.join(__dirname, "bump-consumer.sh");
const SYNC = path.join(__dirname, "sync-agent-rules.mjs");

const GIT_ENV = {
  PATH: process.env.PATH,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "protocol.file.allow",
  GIT_CONFIG_VALUE_0: "always",
  GIT_CONFIG_KEY_1: "init.defaultBranch",
  GIT_CONFIG_VALUE_1: "main",
};

function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...GIT_ENV, HOME: cwd } });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/**
 * Builds a shared-tooling origin with three commits on main and one on a side
 * branch, a full clone of it, a consumer origin that pins the first commit, and
 * a clone of the consumer.
 */
function fixture({ rules = false, branch = "main" } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bump-consumer-"));
  const toolingOrigin = path.join(root, "tooling-origin");
  fs.mkdirSync(toolingOrigin);
  git(toolingOrigin, "init", "-q");
  write(path.join(toolingOrigin, "rules", "shared.mdc"), "---\ndescription: Shared rule\n---\nfirst\n");
  write(path.join(toolingOrigin, "scripts", "sync-agent-rules.mjs"), fs.readFileSync(SYNC, "utf8"));
  git(toolingOrigin, "add", "-A");
  git(toolingOrigin, "commit", "-q", "-m", "one");
  const one = git(toolingOrigin, "rev-parse", "HEAD");
  write(path.join(toolingOrigin, "rules", "shared.mdc"), "---\ndescription: Shared rule\n---\nsecond\n");
  git(toolingOrigin, "commit", "-q", "-am", "two");
  const two = git(toolingOrigin, "rev-parse", "HEAD");
  write(path.join(toolingOrigin, "rules", "shared.mdc"), "---\ndescription: Shared rule\n---\nthird\n");
  git(toolingOrigin, "commit", "-q", "-am", "three");
  const three = git(toolingOrigin, "rev-parse", "HEAD");
  git(toolingOrigin, "checkout", "-q", "-b", "side", one);
  write(path.join(toolingOrigin, "side.txt"), "not on main\n");
  git(toolingOrigin, "add", "-A");
  git(toolingOrigin, "commit", "-q", "-m", "side");
  const side = git(toolingOrigin, "rev-parse", "HEAD");
  git(toolingOrigin, "checkout", "-q", "main");

  const tooling = path.join(root, "tooling");
  git(root, "clone", "-q", toolingOrigin, tooling);
  git(tooling, "fetch", "-q", "origin", "side");

  const seed = path.join(root, "seed");
  fs.mkdirSync(seed);
  git(seed, "init", "-q");
  if (branch !== "main") git(seed, "checkout", "-q", "-b", branch);
  write(path.join(seed, "README.md"), "consumer\n");
  git(seed, "submodule", "add", "-q", toolingOrigin, ".shared-tooling");
  git(path.join(seed, ".shared-tooling"), "checkout", "-q", one);
  if (rules) {
    fs.mkdirSync(path.join(seed, ".cursor", "rules"), { recursive: true });
    fs.symlinkSync("../../.shared-tooling/rules/shared.mdc", path.join(seed, ".cursor", "rules", "shared.mdc"));
    const made = spawnSync("node", [SYNC, ".", "--quiet"], { cwd: seed, encoding: "utf8" });
    assert.equal(made.status, 0, made.stderr);
  }
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "initial");

  const consumerOrigin = path.join(root, "consumer-origin.git");
  git(root, "clone", "-q", "--bare", seed, consumerOrigin);
  const consumer = path.join(root, "consumer");
  git(root, "clone", "-q", consumerOrigin, consumer);

  return { root, tooling, consumer, consumerOrigin, branch, commits: { one, two, three, side } };
}

function bump(fx, sha, env = {}) {
  const args = [SCRIPT, fx.tooling];
  if (sha) args.push(sha);
  return spawnSync("bash", args, {
    cwd: fx.consumer,
    encoding: "utf8",
    env: { ...GIT_ENV, HOME: fx.root, BRANCH: fx.branch, ...env },
  });
}

function pin(fx) {
  return git(fx.consumerOrigin, "ls-tree", fx.branch, ".shared-tooling").split(/\s+/)[2];
}

function subject(fx) {
  return git(fx.consumerOrigin, "log", "-1", "--format=%s", fx.branch);
}

function cleanup(fx) {
  fs.rmSync(fx.root, { recursive: true, force: true });
}

test("pins the dispatched commit, not the tip of main", () => {
  const fx = fixture();
  try {
    const result = bump(fx, fx.commits.two);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(pin(fx), fx.commits.two);
    assert.equal(subject(fx), `chore(deps): update shared-tooling to ${fx.commits.two.slice(0, 7)}`);
  } finally {
    cleanup(fx);
  }
});

test("uses the tip of main when no commit is given", () => {
  const fx = fixture();
  try {
    const result = bump(fx, "");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(pin(fx), fx.commits.three);
  } finally {
    cleanup(fx);
  }
});

test("uses the newest release when no commit is given and main is ahead of it", () => {
  const fx = fixture();
  try {
    git(fx.tooling, "tag", "v1.0.0", fx.commits.one);
    git(fx.tooling, "tag", "v1.10.0", fx.commits.two);
    git(fx.tooling, "tag", "v1.9.0", fx.commits.one);
    const result = bump(fx, "");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(pin(fx), fx.commits.two);
  } finally {
    cleanup(fx);
  }
});

test("makes no commit when the pin is already there", () => {
  const fx = fixture();
  try {
    const result = bump(fx, fx.commits.one);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Already up to date/);
    assert.equal(subject(fx), "initial");
  } finally {
    cleanup(fx);
  }
});

test("refuses a commit that is not on main", () => {
  const fx = fixture();
  try {
    const result = bump(fx, fx.commits.side);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /not on shared-tooling's main/);
    assert.equal(pin(fx), fx.commits.one);
  } finally {
    cleanup(fx);
  }
});

test("refuses anything that is not a full commit id", () => {
  const fx = fixture();
  try {
    for (const bad of ["main", "abc1234", "$(touch pwned)", `${fx.commits.two} --force`]) {
      const result = bump(fx, bad);
      assert.notEqual(result.status, 0, bad);
      assert.match(result.stderr, /not a full commit id/);
    }
    assert.equal(pin(fx), fx.commits.one);
    assert.ok(!fs.existsSync(path.join(fx.consumer, "pwned")));
  } finally {
    cleanup(fx);
  }
});

test("keeps a newer pin when an older dispatch arrives late", () => {
  const fx = fixture();
  try {
    assert.equal(bump(fx, fx.commits.three).status, 0);
    const result = bump(fx, fx.commits.two);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /already newer/);
    assert.equal(pin(fx), fx.commits.three);
  } finally {
    cleanup(fx);
  }
});

test("regenerates Claude rules from the pinned content in the same commit", () => {
  const fx = fixture({ rules: true });
  try {
    const result = bump(fx, fx.commits.two);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(pin(fx), fx.commits.two);
    const rule = git(fx.consumerOrigin, "show", `${fx.branch}:.claude/rules/shared.md`);
    assert.match(rule, /second/);
    assert.doesNotMatch(rule, /third/);
    const changed = git(fx.consumerOrigin, "show", "--name-only", "--format=", fx.branch).split("\n").sort();
    assert.deepEqual(changed, [".claude/rules/shared.md", ".shared-tooling"]);
  } finally {
    cleanup(fx);
  }
});

test("moves an initialized submodule, and can do it twice", () => {
  const fx = fixture({ rules: true });
  try {
    git(fx.consumer, "submodule", "update", "-q", "--init", ".shared-tooling");
    assert.equal(bump(fx, fx.commits.two).status, 0);
    const result = bump(fx, fx.commits.three);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(pin(fx), fx.commits.three);
    assert.match(git(fx.consumerOrigin, "show", `${fx.branch}:.claude/rules/shared.md`), /third/);
  } finally {
    cleanup(fx);
  }
});

test("redoes the bump when the push is rejected", () => {
  const fx = fixture({ rules: true });
  try {
    // The first push is refused once, as if the branch had moved meanwhile.
    const hook = path.join(fx.consumerOrigin, "hooks", "pre-receive");
    const flag = path.join(fx.root, "refused-once");
    fs.writeFileSync(hook, `#!/bin/sh\nif [ ! -e "${flag}" ]; then touch "${flag}"; echo refused >&2; exit 1; fi\n`);
    fs.chmodSync(hook, 0o755);

    const result = bump(fx, fx.commits.two);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Push rejected \(attempt 1 of 5\)/);
    assert.equal(pin(fx), fx.commits.two);
    assert.match(git(fx.consumerOrigin, "show", `${fx.branch}:.claude/rules/shared.md`), /second/);
  } finally {
    cleanup(fx);
  }
});

test("keeps a pin that this checkout of shared-tooling has not seen yet", () => {
  const fx = fixture();
  try {
    // A fourth commit lands, and a newer run pins it, after the tooling clone was made.
    const toolingOrigin = git(fx.tooling, "remote", "get-url", "origin");
    write(path.join(toolingOrigin, "four.txt"), "four\n");
    git(toolingOrigin, "add", "-A");
    git(toolingOrigin, "commit", "-q", "-m", "four");
    const four = git(toolingOrigin, "rev-parse", "HEAD");
    const other = path.join(fx.root, "other");
    git(fx.root, "clone", "-q", fx.consumerOrigin, other);
    git(other, "update-index", "--cacheinfo", `160000,${four},.shared-tooling`);
    git(other, "commit", "-q", "-m", "newer bump");
    git(other, "push", "-q", "origin", "main");

    const result = bump(fx, fx.commits.three);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /already newer/);
    assert.equal(pin(fx), four);
  } finally {
    cleanup(fx);
  }
});

for (const [name, target, file = "leak.mdc"] of [
  ["git's config", "../../.git/config"],
  ["a file outside the repo", "../../../outside.txt"],
  ["a tracked file outside the rules folder", "../../README.md"],
  ["git's config, from a hidden file name", "../../.git/config", ".leak.mdc"],
]) {
  test(`refuses a rule source that links to ${name}`, () => {
    const fx = fixture({ rules: true });
    try {
      write(path.join(fx.root, "outside.txt"), "outside\n");
      const other = path.join(fx.root, "other");
      git(fx.root, "clone", "-q", fx.consumerOrigin, other);
      fs.symlinkSync(target, path.join(other, ".cursor", "rules", file));
      git(other, "add", "-A");
      git(other, "commit", "-q", "-m", "add a link");
      git(other, "push", "-q", "origin", "main");

      const result = bump(fx, fx.commits.two);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /rule source .cursor\/rules\/\.?leak.mdc/);
      assert.equal(pin(fx), fx.commits.one);
      assert.equal(subject(fx), "add a link");
    } finally {
      cleanup(fx);
    }
  });
}

test("a rule link whose target is missing does not stop the bump", () => {
  const fx = fixture({ rules: true });
  try {
    const other = path.join(fx.root, "other");
    git(fx.root, "clone", "-q", fx.consumerOrigin, other);
    fs.symlinkSync("../../.shared-tooling/rules/gone.mdc", path.join(other, ".cursor", "rules", "gone.mdc"));
    git(other, "add", "-A");
    git(other, "commit", "-q", "-m", "add a stale link");
    git(other, "push", "-q", "origin", "main");

    const result = bump(fx, fx.commits.two);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(pin(fx), fx.commits.two);
  } finally {
    cleanup(fx);
  }
});

test("refuses a rules folder that is itself a link", () => {
  const fx = fixture({ rules: true });
  try {
    const other = path.join(fx.root, "other");
    git(fx.root, "clone", "-q", fx.consumerOrigin, other);
    write(path.join(other, "elsewhere", "plain.mdc"), "plain\n");
    fs.symlinkSync("../.git/config", path.join(other, "elsewhere", "leak.mdc"));
    fs.rmSync(path.join(other, ".cursor", "rules"), { recursive: true, force: true });
    fs.symlinkSync("../elsewhere", path.join(other, ".cursor", "rules"));
    git(other, "add", "-A");
    git(other, "commit", "-q", "-m", "link the rules folder");
    git(other, "push", "-q", "origin", "main");

    const result = bump(fx, fx.commits.two);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /\.cursor\/rules is a link/);
    assert.equal(pin(fx), fx.commits.one);
    assert.equal(subject(fx), "link the rules folder");
  } finally {
    cleanup(fx);
  }
});

test("refuses a tooling checkout inside the consumer repo", () => {
  const fx = fixture();
  try {
    const inside = path.join(fx.consumer, ".bump-tooling");
    git(fx.root, "clone", "-q", fx.tooling, inside);
    const result = spawnSync("bash", [SCRIPT, inside, fx.commits.two], {
      cwd: fx.consumer,
      encoding: "utf8",
      env: { ...GIT_ENV, HOME: fx.root, BRANCH: fx.branch },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /must be outside the consumer repo/);
    assert.equal(pin(fx), fx.commits.one);
  } finally {
    cleanup(fx);
  }
});

test("starts from the remote tip when the checkout is behind", () => {
  const fx = fixture();
  try {
    const other = path.join(fx.root, "other");
    git(fx.root, "clone", "-q", fx.consumerOrigin, other);
    write(path.join(other, "NOTES.md"), "landed meanwhile\n");
    git(other, "add", "-A");
    git(other, "commit", "-q", "-m", "meanwhile");
    git(other, "push", "-q", "origin", "main");

    const result = bump(fx, fx.commits.two);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(pin(fx), fx.commits.two);
    assert.equal(git(fx.consumerOrigin, "show", "main:NOTES.md"), "landed meanwhile");
  } finally {
    cleanup(fx);
  }
});

test("pushes to the consumer's own default branch", () => {
  const fx = fixture({ branch: "develop" });
  try {
    const result = bump(fx, fx.commits.three);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(pin(fx), fx.commits.three);
  } finally {
    cleanup(fx);
  }
});

test("fails when .shared-tooling is a plain folder", () => {
  const fx = fixture();
  try {
    const other = path.join(fx.root, "other");
    git(fx.root, "clone", "-q", fx.consumerOrigin, other);
    git(other, "rm", "-q", "--cached", ".shared-tooling");
    git(other, "config", "-f", ".gitmodules", "--remove-section", "submodule..shared-tooling");
    fs.rmSync(path.join(other, ".shared-tooling"), { recursive: true, force: true });
    write(path.join(other, ".shared-tooling", "copy.txt"), "a copied folder\n");
    git(other, "add", "-A");
    git(other, "commit", "-q", "-m", "copy");
    git(other, "push", "-q", "origin", "main");

    const result = bump(fx, fx.commits.two);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /is not a submodule/);
  } finally {
    cleanup(fx);
  }
});

/** Puts the local CI script on shared-tooling's main and Husky hooks in the consumer. */
function hookFixture({ prePush = null, husky = true, script = true } = {}) {
  const fx = fixture();
  write(path.join(fx.tooling, "templates", "pre-push"), "shared hook\n");
  if (script) {
    const origin = path.join(fx.root, "tooling-origin");
    write(path.join(origin, "husky", "local-ci.sh"), "#!/bin/bash\n");
    git(origin, "add", "husky");
    git(origin, "commit", "-q", "-m", "four");
    git(fx.tooling, "fetch", "-q", "origin", "main");
  }
  if (husky) {
    write(path.join(fx.consumer, ".husky", "pre-commit"), "own\n");
    if (prePush) write(path.join(fx.consumer, ".husky", "pre-push"), prePush);
    git(fx.consumer, "add", "-A");
    git(fx.consumer, "commit", "-q", "-m", "husky");
    git(fx.consumer, "push", "-q", "origin", fx.branch);
  }
  return fx;
}

function prePushEntry(fx) {
  return git(fx.consumerOrigin, "ls-tree", fx.branch, ".husky/pre-push");
}

test("adds the pre-push hook once to a repo with Husky hooks", () => {
  const fx = hookFixture();
  try {
    assert.equal(bump(fx, "").status, 0);
    assert.match(prePushEntry(fx), /^100755 /);
    assert.equal(git(fx.consumerOrigin, "show", `${fx.branch}:.husky/pre-push`), "shared hook");
    const again = bump(fx, "");
    assert.match(again.stdout, /Already up to date/);
  } finally {
    cleanup(fx);
  }
});

test("keeps a repo's own pre-push hook", () => {
  const fx = hookFixture({ prePush: "own push hook\n" });
  try {
    assert.equal(bump(fx, "").status, 0);
    assert.equal(git(fx.consumerOrigin, "show", `${fx.branch}:.husky/pre-push`), "own push hook");
  } finally {
    cleanup(fx);
  }
});

test("adds no hook without Husky, or when the pinned commit has no script", () => {
  for (const options of [{ husky: false }, { script: false }]) {
    const fx = hookFixture(options);
    try {
      const result = bump(fx, "");
      assert.equal(result.status, 0, result.stderr);
      assert.equal(prePushEntry(fx), "");
    } finally {
      cleanup(fx);
    }
  }
});
