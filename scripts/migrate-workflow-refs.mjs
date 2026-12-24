#!/usr/bin/env node
/**
 * Moves a repo's workflow callers from `@main` to the `v1` tag of the shared
 * FutureHax workflows, and tidies two leftovers on the way.
 *
 * In every `.github/workflows/*.yml` of the target repo:
 *   - `FutureHax/github-workflows/...@main` and the four doctor repos'
 *     reusable workflows and root action at `@main` become `@v1`.
 *   - module-doctor callers of the legacy `doctor-check.yml` move to
 *     `doctor-check-v2.yml`.
 *   - a `commons_doctor_version:` override is removed, so the workflow's own
 *     default applies. A `with:` block left empty goes with it.
 *
 * A ref pinned to a commit SHA or another tag is left alone, and so is every
 * other repo's workflow (the shared-tooling secret scan among them).
 *
 * Usage: node migrate-workflow-refs.mjs [repo] [--check] [--quiet]
 *   --check   change nothing; exit 1 when a file would change
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const DOCTORS = "futurehax-(?:module|next|commons|kmp)-doctor";
const REUSABLE = new RegExp(
  `(FutureHax/(?:github-workflows|${DOCTORS})/\\.github/workflows/[A-Za-z0-9._-]+\\.ya?ml)@main(?![A-Za-z0-9._/-])`,
  "g",
);
const ROOT_ACTION = new RegExp(`(uses:\\s*FutureHax/${DOCTORS})@main(?![A-Za-z0-9._/-])`, "g");
const LEGACY_MODULE_DOCTOR =
  /(FutureHax\/futurehax-module-doctor\/\.github\/workflows\/)doctor-check\.yml(@(?:main|v1)(?![A-Za-z0-9._/-]))/g;
// A one-line scalar override. A block or nested value is not touched.
const COMMONS_OVERRIDE = /^[ \t]*commons_doctor_version:[ \t]*[^\s#|>{[][^#]*?(?:[ \t]+#.*)?$/;
const WITH_KEY = /^[ \t]*with:[ \t]*(?:#.*)?$/;

/** Returns the migrated text of one workflow file. */
export function migrateWorkflow(text) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const drop = new Set();
  for (const [index, line] of lines.entries()) {
    if (!COMMONS_OVERRIDE.test(line)) continue;
    const parent = parentOf(lines, index);
    // Only a caller's `with:` input is an override. An input declaration
    // under `inputs:` has the same key and must stay.
    if (parent === -1 || !WITH_KEY.test(lines[parent])) continue;
    drop.add(index);
    if (blockIsEmpty(lines, parent, drop)) {
      for (let i = parent; i < blockEnd(lines, parent); i += 1) drop.add(i);
    }
  }
  return lines
    .filter((_, index) => !drop.has(index))
    .map((line) =>
      isComment(line)
        ? line
        : line
            .replace(LEGACY_MODULE_DOCTOR, "$1doctor-check-v2.yml$2")
            .replace(REUSABLE, "$1@v1")
            .replace(ROOT_ACTION, "$1@v1"),
    )
    .join(eol);
}

function isComment(line) {
  return /^[ \t]*#/.test(line);
}

function isBlankOrComment(line) {
  return line.trim() === "" || isComment(line);
}

function indentOf(line) {
  return line.match(/^[ \t]*/)[0].length;
}

/** Index of the nearest line above `index` with a smaller indent, or -1. */
function parentOf(lines, index) {
  const indent = indentOf(lines[index]);
  for (let i = index - 1; i >= 0; i -= 1) {
    if (isBlankOrComment(lines[i])) continue;
    if (indentOf(lines[i]) < indent) return i;
  }
  return -1;
}

/**
 * Index just past the block that `parent` opens. Trailing blank lines and
 * comments belong to whatever follows, so they are left out.
 */
function blockEnd(lines, parent) {
  const indent = indentOf(lines[parent]);
  let end = parent + 1;
  for (let i = parent + 1; i < lines.length; i += 1) {
    if (lines[i].trim() === "") continue;
    if (indentOf(lines[i]) <= indent) break;
    end = i + 1;
  }
  return end;
}

/** True when nothing but dropped lines, comments and blanks is left under `parent`. */
function blockIsEmpty(lines, parent, drop) {
  for (let i = parent + 1; i < blockEnd(lines, parent); i += 1) {
    if (!drop.has(i) && !isBlankOrComment(lines[i])) return false;
  }
  return true;
}

/** Migrates every workflow file of `repo`. Returns the relative paths that changed (or would). */
export function migrateRepo(repo, { check = false } = {}) {
  const dir = path.join(repo, ".github", "workflows");
  if (!fs.existsSync(dir)) return [];
  const changed = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (!/\.ya?ml$/.test(name)) continue;
    const file = path.join(dir, name);
    if (!fs.statSync(file).isFile()) continue;
    const before = fs.readFileSync(file, "utf8");
    const after = migrateWorkflow(before);
    if (after === before) continue;
    changed.push(path.join(".github", "workflows", name));
    if (!check) fs.writeFileSync(file, after);
  }
  return changed;
}

function main(argv) {
  const flags = new Set(argv.filter((a) => a.startsWith("--")));
  const positional = argv.filter((a) => !a.startsWith("--"));
  for (const flag of flags) {
    if (flag !== "--check" && flag !== "--quiet") {
      console.error(`Unknown option: ${flag}`);
      return 2;
    }
  }
  if (positional.length > 1) {
    console.error("Usage: migrate-workflow-refs.mjs [repo] [--check] [--quiet]");
    return 2;
  }
  const repo = path.resolve(positional[0] ?? ".");
  const check = flags.has("--check");
  const changed = migrateRepo(repo, { check });
  if (!flags.has("--quiet")) {
    for (const file of changed) console.log(`${check ? "would update" : "updated"} ${file}`);
    if (changed.length === 0) console.log("Nothing to migrate.");
  }
  return check && changed.length > 0 ? 1 : 0;
}

// Compare real paths: Node resolves the main module through symlinks.
const invoked = process.argv[1] && fs.existsSync(process.argv[1]) ? fs.realpathSync(process.argv[1]) : "";
if (invoked === fs.realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}
