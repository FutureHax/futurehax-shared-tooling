import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { migrateRepo, migrateWorkflow } from "./migrate-workflow-refs.mjs";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "migrate-workflow-refs.mjs");

function makeRepo(t, files) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "migrate-workflow-refs-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(repo, ".github", "workflows", name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return repo;
}

test("moves github-workflows callers from main to v1", () => {
  const before = [
    "jobs:",
    "  ci:",
    "    uses: FutureHax/github-workflows/.github/workflows/foundry-module-ci.yml@main",
    "    secrets: inherit",
    "",
  ].join("\n");
  assert.equal(migrateWorkflow(before), before.replace("foundry-module-ci.yml@main", "foundry-module-ci.yml@v1"));
});

test("moves a legacy module-doctor caller to doctor-check-v2 at v1", () => {
  assert.equal(
    migrateWorkflow("    uses: FutureHax/futurehax-module-doctor/.github/workflows/doctor-check.yml@main\n"),
    "    uses: FutureHax/futurehax-module-doctor/.github/workflows/doctor-check-v2.yml@v1\n",
  );
});

test("keeps the next-doctor legacy workflow name and moves it to v1", () => {
  assert.equal(
    migrateWorkflow("    uses: FutureHax/futurehax-next-doctor/.github/workflows/doctor-check.yml@main\n"),
    "    uses: FutureHax/futurehax-next-doctor/.github/workflows/doctor-check.yml@v1\n",
  );
});

test("moves the doctor root action and the kmp and commons workflows", () => {
  const before = [
    "      - uses: FutureHax/futurehax-next-doctor@main",
    "    uses: FutureHax/futurehax-kmp-doctor/.github/workflows/doctor-check-v2.yml@main",
    "    uses: FutureHax/futurehax-commons-doctor/.github/workflows/doctor-check-v2.yml@main",
  ].join("\n");
  assert.equal(migrateWorkflow(before), before.replaceAll("@main", "@v1"));
});

test("leaves pinned refs, other repos and comments alone", () => {
  const before = [
    "    uses: FutureHax/github-workflows/.github/workflows/semantic-release.yml@1de6aff247730c5ab9e4e0efa5322ebaee00e72e",
    "    uses: FutureHax/github-workflows/.github/workflows/semantic-release.yml@v1.1.0",
    "    uses: FutureHax/github-workflows/.github/workflows/semantic-release.yml@main-next",
    "    uses: FutureHax/futurehax-shared-tooling/.github/workflows/secret-scan.yml@main",
    "    uses: actions/checkout@main",
    "    # uses: FutureHax/github-workflows/.github/workflows/foundry-module-ci.yml@main",
    "",
  ].join("\n");
  assert.equal(migrateWorkflow(before), before);
});

test("removes a commons_doctor_version override and the with block it leaves empty", () => {
  const before = [
    "  doctor:",
    "    uses: FutureHax/futurehax-next-doctor/.github/workflows/doctor-check-v2.yml@main",
    "    with:",
    '      commons_doctor_version: "^0.4.0"',
    "    secrets: inherit",
    "",
  ].join("\n");
  assert.equal(
    migrateWorkflow(before),
    [
      "  doctor:",
      "    uses: FutureHax/futurehax-next-doctor/.github/workflows/doctor-check-v2.yml@v1",
      "    secrets: inherit",
      "",
    ].join("\n"),
  );
});

test("keeps a with block that still has another input", () => {
  for (const withLines of [
    ['      commons_doctor_version: "^0.5.0"', "      run_commons: true"],
    ["      run_commons: true", '      commons_doctor_version: "^0.5.0"'],
  ]) {
    const before = ["    with:", ...withLines, "    secrets: inherit", ""].join("\n");
    assert.equal(
      migrateWorkflow(before),
      ["    with:", "      run_commons: true", "    secrets: inherit", ""].join("\n"),
    );
  }
});

test("removes a with block that holds only the override and comments", () => {
  const before = [
    "    uses: FutureHax/futurehax-next-doctor/.github/workflows/doctor-check-v2.yml@v1",
    "    with: # inputs",
    "      # pin commons-doctor",
    "",
    '      commons_doctor_version: "^0.4.0" # old',
    "",
    "    secrets: inherit",
    "",
  ].join("\n");
  assert.equal(
    migrateWorkflow(before),
    [
      "    uses: FutureHax/futurehax-next-doctor/.github/workflows/doctor-check-v2.yml@v1",
      "",
      "    secrets: inherit",
      "",
    ].join("\n"),
  );
});

test("leaves an input declaration and a block value alone", () => {
  const declaration = [
    "on:",
    "  workflow_call:",
    "    inputs:",
    "      commons_doctor_version:",
    "        type: string",
    '        default: "latest"',
    "",
  ].join("\n");
  assert.equal(migrateWorkflow(declaration), declaration);

  const scalarUnderInputs = ["    inputs:", "      commons_doctor_version: latest", ""].join("\n");
  assert.equal(migrateWorkflow(scalarUnderInputs), scalarUnderInputs);

  const blockValue = ["    with:", "      commons_doctor_version: >-", "        ^0.5.0", ""].join("\n");
  assert.equal(migrateWorkflow(blockValue), blockValue);
});

test("runs when it is invoked through a symlink", (t) => {
  const repo = makeRepo(t, {
    "ci.yml": "    uses: FutureHax/github-workflows/.github/workflows/foundry-module-ci.yml@main\n",
  });
  const link = path.join(repo, "linked.mjs");
  fs.symlinkSync(SCRIPT, link);
  const run = spawnSync(process.execPath, [link, repo, "--check"], { encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.match(run.stdout, /would update/);
});

test("keeps CRLF line endings and is idempotent", () => {
  const before = "    uses: FutureHax/github-workflows/.github/workflows/ci.yml@main\r\n    secrets: inherit\r\n";
  const once = migrateWorkflow(before);
  assert.equal(once, before.replace("@main", "@v1"));
  assert.equal(migrateWorkflow(once), once);
});

test("migrateRepo rewrites only files that change, and --check changes nothing", (t) => {
  const repo = makeRepo(t, {
    "ci.yml": "    uses: FutureHax/github-workflows/.github/workflows/foundry-module-ci.yml@main\n",
    "other.yaml": "    uses: actions/checkout@v6\n",
    "notes.txt": "FutureHax/github-workflows/.github/workflows/foundry-module-ci.yml@main\n",
  });
  const ci = path.join(repo, ".github", "workflows", "ci.yml");
  assert.deepEqual(migrateRepo(repo, { check: true }), [path.join(".github", "workflows", "ci.yml")]);
  assert.match(fs.readFileSync(ci, "utf8"), /@main/);

  const check = spawnSync(process.execPath, [SCRIPT, repo, "--check"], { encoding: "utf8" });
  assert.equal(check.status, 1);
  assert.match(check.stdout, /would update/);

  const run = spawnSync(process.execPath, [SCRIPT, repo], { encoding: "utf8" });
  assert.equal(run.status, 0);
  assert.match(fs.readFileSync(ci, "utf8"), /foundry-module-ci\.yml@v1/);
  assert.match(fs.readFileSync(path.join(repo, ".github", "workflows", "notes.txt"), "utf8"), /@main/);
  assert.deepEqual(migrateRepo(repo), []);
});

test("a repo without workflows is a no-op, and an unknown flag is an error", (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "migrate-workflow-refs-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  assert.deepEqual(migrateRepo(repo), []);
  assert.equal(spawnSync(process.execPath, [SCRIPT, repo, "--nope"], { encoding: "utf8" }).status, 2);
});
