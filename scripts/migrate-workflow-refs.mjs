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
const COMMONS_OVERRIDE = /^[ \t]*commons_doctor_version:.*$/;

/** Returns the migrated text of one workflow file. */
export function migrateWorkflow(text) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const out = [];
  for (const [index, line] of lines.entries()) {
    if (isComment(line)) {
      out.push(line);
      continue;
    }
    if (COMMONS_OVERRIDE.test(line)) {
      dropEmptyWith(out, lines, index);
      continue;
    }
    out.push(
      line
        .replace(LEGACY_MODULE_DOCTOR, "$1doctor-check-v2.yml$2")
        .replace(REUSABLE, "$1@v1")
        .replace(ROOT_ACTION, "$1@v1"),
    );
  }
  return out.join(eol);
}

function isComment(line) {
  return /^[ \t]*#/.test(line);
}

function indentOf(line) {
  return line.match(/^[ \t]*/)[0].length;
}

/**
 * When the removed line was the only key under `with:`, removes that `with:`
 * line too. `out` ends with the lines before the removed one.
 */
function dropEmptyWith(out, lines, removedIndex) {
  const last = out.length - 1;
  if (last < 0 || !/^[ \t]*with:[ \t]*$/.test(out[last])) return;
  const withIndent = indentOf(out[last]);
  for (let i = removedIndex + 1; i < lines.length; i += 1) {
    const next = lines[i];
    if (next.trim() === "" || isComment(next)) continue;
    // Another key at a deeper indent means `with:` still has content.
    if (indentOf(next) > withIndent) return;
    break;
  }
  out.pop();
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

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
