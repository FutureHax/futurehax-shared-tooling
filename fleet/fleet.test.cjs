"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const root = path.join(__dirname, "..");
const manifestPath = path.join(root, "fleet.json");
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

const TYPES = ["foundry-module", "next-app", "kmp-app", "mcp-server", "node", "template"];
const DOCTORS = ["module", "next", "commons", "kmp", null];
const KEYS = ["repo", "type", "doctor", "audit", "reason", "propagate", "canonicalLocalDir"];
const NAME = /^[A-Za-z0-9._-]+$/;

test("manifest has an org and a non-empty repo list", () => {
  assert.equal(manifest.org, "FutureHax");
  assert.ok(Array.isArray(manifest.repos));
  assert.ok(manifest.repos.length > 0);
});

test("repo names are unique, ignoring case", () => {
  const seen = new Map();
  for (const { repo } of manifest.repos) {
    const key = String(repo).toLowerCase();
    assert.ok(!seen.has(key), `duplicate repo: ${repo} / ${seen.get(key)}`);
    seen.set(key, repo);
  }
});

test("repos are sorted by name, ignoring case", () => {
  const names = manifest.repos.map((r) => r.repo.toLowerCase());
  assert.deepEqual(names, [...names].sort());
});

for (const entry of manifest.repos) {
  test(`entry ${entry.repo} is well formed`, () => {
    assert.match(entry.repo, NAME);
    for (const key of Object.keys(entry)) {
      assert.ok(KEYS.includes(key), `unknown key: ${key}`);
    }
    assert.ok(TYPES.includes(entry.type), `unknown type: ${entry.type}`);
    assert.ok("doctor" in entry, "doctor is required (use null for none)");
    assert.ok(DOCTORS.includes(entry.doctor), `unknown doctor: ${entry.doctor}`);
    if ("audit" in entry) {
      assert.equal(entry.audit, false, "audit may only be set to false");
      assert.ok(typeof entry.reason === "string" && entry.reason.trim().length > 0, "audit: false needs a reason");
    } else {
      assert.ok(!("reason" in entry), "reason is only for audit: false");
    }
    if ("propagate" in entry) {
      assert.equal(entry.propagate, false, "propagate may only be set to false");
    }
    if ("canonicalLocalDir" in entry) {
      assert.match(entry.canonicalLocalDir, NAME);
    }
  });
}

test("propagate.jq lists every repo that does not opt out", (t) => {
  const jq = spawnSync("jq", ["-r", "-f", path.join(__dirname, "propagate.jq"), manifestPath], { encoding: "utf8" });
  if (jq.error && jq.error.code === "ENOENT") {
    t.skip("jq is not installed");
    return;
  }
  assert.equal(jq.status, 0, jq.stderr);
  const expected = manifest.repos.filter((r) => r.propagate !== false).map((r) => r.repo);
  assert.deepEqual(jq.stdout.trim().split("\n"), expected);
});

for (const doctor of ["module", "next"]) {
  test(`audit.jq lists every ${doctor} repo that does not opt out`, (t) => {
    const jq = spawnSync(
      "jq",
      ["-r", "--arg", "doctor", doctor, "-f", path.join(__dirname, "audit.jq"), manifestPath],
      {
        encoding: "utf8",
      },
    );
    if (jq.error && jq.error.code === "ENOENT") {
      t.skip("jq is not installed");
      return;
    }
    assert.equal(jq.status, 0, jq.stderr);
    const expected = manifest.repos.filter((r) => r.doctor === doctor && r.audit !== false).map((r) => r.repo);
    assert.ok(expected.length > 0);
    assert.deepEqual(jq.stdout.trim().split("\n"), expected);
  });
}
