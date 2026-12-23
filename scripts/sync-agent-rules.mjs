#!/usr/bin/env node
// Generates Claude Code rules from Cursor rules.
//
//   node sync-agent-rules.mjs [repo] [--check] [--force] [--quiet]
//
// For each <repo>/.cursor/rules/<name>.mdc it writes <repo>/.claude/rules/<name>.md:
// the body is copied byte for byte, `description` is kept, `globs` becomes
// `paths`, and `alwaysApply` is dropped (a rule with `alwaysApply: true` gets no
// `paths`, so Claude Code loads it in every session). Nothing under `.cursor` is
// ever written. See the README section "Agent rules" for the details.

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const SOURCE_DIR = path.join(".cursor", "rules");
const TARGET_DIR = path.join(".claude", "rules");
const MARKER = "# Generated from .cursor/rules/";

/**
 * Splits a rule file into frontmatter lines and body. The body is returned
 * untouched. A file with no closed frontmatter block is all body.
 * @param {string} source
 * @returns {{ frontmatter: string[] | null, body: string }}
 */
export function splitFrontmatter(source) {
  const text = source.startsWith("\uFEFF") ? source.slice(1) : source;
  const open = /^---[ \t]*\r?\n/.exec(text);
  if (!open) return { frontmatter: null, body: source };
  const close = /^---[ \t]*(\r?\n|$)/m.exec(text.slice(open[0].length));
  if (!close) return { frontmatter: null, body: source };
  const start = open[0].length;
  const block = text.slice(start, start + close.index);
  const body = text.slice(start + close.index + close[0].length);
  const frontmatter = block.split(/\r?\n/);
  if (frontmatter.at(-1) === "") frontmatter.pop();
  return { frontmatter, body };
}

/**
 * Groups frontmatter lines by top-level key. Each entry keeps its raw lines
 * (the `key:` line and any indented or list continuation lines).
 * @param {string[]} lines
 * @returns {Map<string, { inline: string, lines: string[] }>}
 */
/**
 * Drops a trailing YAML comment: a `#` at the start of the value or after
 * whitespace, outside quotes. `a#b` and `"a # b"` are left alone.
 */
function stripComment(value) {
  let quote = "";
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /[ \t]/.test(value[i - 1]))) {
      return value.slice(0, i);
    }
  }
  return value;
}

function readEntries(lines) {
  const entries = new Map();
  let current = null;
  for (const line of lines) {
    const match = /^([A-Za-z_][\w-]*):(?:[ \t]+(.*))?$/.exec(line);
    if (match) {
      current = { inline: stripComment(match[2] ?? "").trim(), lines: [line] };
      entries.set(match[1], current);
    } else if (
      current &&
      (/^[ \t]/.test(line) ||
        /^-[ \t]/.test(line) ||
        line.trim() === "" ||
        // The closing bracket of a multi-line flow array may sit in column 0.
        (current.inline.startsWith("[") && /^\][ \t]*(#.*)?$/.test(line)))
    ) {
      current.lines.push(line);
    } else {
      current = null;
    }
  }
  for (const entry of entries.values()) {
    while (entry.lines.length > 1 && entry.lines.at(-1).trim() === "") entry.lines.pop();
  }
  return entries;
}

function unquote(value) {
  const v = value.trim();
  if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
    return v.slice(1, -1);
  }
  return v;
}

/** Splits on commas that are not inside braces, brackets or quotes. */
function splitTopLevel(value) {
  const parts = [];
  let depth = 0;
  let quote = "";
  let current = "";
  for (const ch of value) {
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "{" || ch === "[") {
      depth += 1;
    } else if (ch === "}" || ch === "]") {
      depth = Math.max(0, depth - 1);
    } else if (ch === "," && depth === 0) {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

/**
 * Index of the `]` that closes a flow array starting at index 0, or the string
 * length when it is never closed. Brackets inside quotes or inside a pattern
 * (`[a-z]`) do not count.
 */
function flowEnd(flow) {
  let depth = 0;
  let quote = "";
  for (let i = 0; i < flow.length; i += 1) {
    const ch = flow[i];
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "[" || ch === "{") {
      depth += 1;
    } else if (ch === "]" || ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return flow.length;
}

/**
 * Reads Cursor's `globs` in any of the forms it accepts: a flow array
 * (`["a", "b"]`, on one line or several), a block list, a single pattern, or a
 * comma-separated string. YAML comments are ignored.
 * @param {{ inline: string, lines: string[] } | undefined} entry
 * @returns {string[]}
 */
export function parseGlobs(entry) {
  if (!entry) return [];
  let items;
  if (entry.inline === "") {
    items = entry.lines
      .slice(1)
      .map((line) => /^\s*-\s+(.*)$/.exec(stripComment(line))?.[1])
      .filter((item) => item !== undefined);
  } else if (entry.inline.startsWith("[")) {
    // A flow array may continue on the following lines.
    const flow = [entry.inline, ...entry.lines.slice(1).map((line) => stripComment(line).trim())].join(" ").trim();
    items = splitTopLevel(flow.slice(1, flowEnd(flow)));
  } else {
    items = splitTopLevel(unquote(entry.inline));
  }
  return items.map(unquote).filter((item) => item !== "");
}

/**
 * Converts the text of a `.mdc` rule into the text of a `.claude/rules` file.
 * @param {string} source Content of the `.mdc` file.
 * @param {string} name Rule name without extension, used in the header comment.
 */
export function convertRule(source, name) {
  const { frontmatter, body } = splitFrontmatter(source);
  const eol = /^[^\n]*\r\n/.test(source) ? "\r\n" : "\n";
  const entries = readEntries(frontmatter ?? []);
  const out = ["---", `${MARKER}${name}.mdc by sync-agent-rules. Edit that file, then run the script again.`];

  const description = entries.get("description");
  if (description) out.push(...description.lines);

  const alwaysApply = /^["']?true["']?$/i.test(entries.get("alwaysApply")?.inline ?? "");
  const globs = alwaysApply ? [] : parseGlobs(entries.get("globs"));
  if (globs.length > 0) {
    out.push("paths:");
    for (const glob of globs) out.push(`  - ${JSON.stringify(glob)}`);
  }
  out.push("---");
  return out.join(eol) + eol + body;
}

function isGenerated(content) {
  return content.split(/\r?\n/, 3).some((line) => line.startsWith(MARKER));
}

function lstatOrNull(file) {
  try {
    return fs.lstatSync(file);
  } catch {
    return null;
  }
}

/**
 * Where a write to `target` would land. Follows symlinks whose target does not
 * exist yet, which `fs.existsSync` reports as missing and `fs.writeFileSync`
 * follows anyway.
 */
function resolveWriteTarget(target) {
  let existing = target;
  const rest = [];
  for (let hops = 0; hops < 40; hops += 1) {
    while (lstatOrNull(existing) === null) {
      rest.unshift(path.basename(existing));
      existing = path.dirname(existing);
    }
    if (fs.existsSync(existing)) return path.join(fs.realpathSync(existing), ...rest);
    // A dangling symlink: continue from the place it points at.
    // Resolve the parent first: `..` in the link is relative to where the link
    // really lives, not to the path it was reached by.
    existing = path.resolve(fs.realpathSync(path.dirname(existing)), fs.readlinkSync(existing));
  }
  throw new Error(`Too many symbolic links: ${target}`);
}

/** Throws when `target` resolves to a location inside the repo's `.cursor`. */
function assertOutsideCursor(repo, target) {
  const real = resolveWriteTarget(target);
  const cursor = path.join(fs.realpathSync(repo), ".cursor");
  const realCursor = fs.existsSync(cursor) ? fs.realpathSync(cursor) : cursor;
  for (const dir of new Set([cursor, realCursor])) {
    const rel = path.relative(dir, real);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
      throw new Error(`Refusing to write under .cursor: ${target}`);
    }
  }
}

/** A regular file, or a symlink to one (baseline rules are linked in). */
function isRuleFile(dir, entry) {
  if (entry.isFile()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    return fs.statSync(path.join(dir, entry.name)).isFile();
  } catch {
    return false;
  }
}

/**
 * @typedef {{ action: "create" | "update" | "delete" | "skip", file: string, reason?: string }} Change
 */

/**
 * Brings `.claude/rules` in line with `.cursor/rules`.
 * @param {{ repo?: string, check?: boolean, force?: boolean }} [options]
 * @returns {{ changes: Change[], rules: number }} `changes` lists what was (or,
 * with `check`, would be) written; entries with action `skip` are hand-written
 * files left alone.
 */
export function syncRules({ repo = process.cwd(), check = false, force = false } = {}) {
  const root = path.resolve(repo);
  const sourceDir = path.join(root, SOURCE_DIR);
  const targetDir = path.join(root, TARGET_DIR);
  /** @type {Change[]} */
  const changes = [];

  const names = fs.existsSync(sourceDir)
    ? fs
        .readdirSync(sourceDir, { withFileTypes: true })
        .filter((entry) => entry.name.endsWith(".mdc") && isRuleFile(sourceDir, entry))
        .map((entry) => entry.name.slice(0, -".mdc".length))
        .sort()
    : [];

  for (const name of names) {
    const file = path.join(TARGET_DIR, `${name}.md`);
    const target = path.join(root, file);
    const wanted = convertRule(fs.readFileSync(path.join(sourceDir, `${name}.mdc`), "utf8"), name);
    const current = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : null;
    if (current === wanted) continue;
    if (current !== null && !isGenerated(current) && !force) {
      changes.push({ action: "skip", file, reason: "hand-written file, not generated by this script (use --force)" });
      continue;
    }
    changes.push({ action: current === null ? "create" : "update", file });
    if (!check) {
      assertOutsideCursor(root, target);
      fs.mkdirSync(targetDir, { recursive: true });
      fs.writeFileSync(target, wanted);
    }
  }

  // Generated files whose Cursor rule is gone.
  if (fs.existsSync(targetDir)) {
    const known = new Set(names.map((name) => `${name}.md`));
    for (const entry of fs.readdirSync(targetDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".md") || known.has(entry.name)) continue;
      const target = path.join(targetDir, entry.name);
      if (!isGenerated(fs.readFileSync(target, "utf8"))) continue;
      changes.push({ action: "delete", file: path.join(TARGET_DIR, entry.name) });
      if (!check) {
        assertOutsideCursor(root, target);
        fs.rmSync(target);
      }
    }
  }

  return { changes, rules: names.length };
}

const USAGE = `Usage: sync-agent-rules.mjs [repo] [--check] [--force] [--quiet]

Writes .claude/rules/<name>.md for each .cursor/rules/<name>.mdc in the repo
(default: the current directory).

  --check   Write nothing; exit 1 if any file would be created, updated or deleted.
  --force   Overwrite .claude/rules files that this script did not generate.
  --quiet   Print only problems.
`;

/** @param {string[]} argv */
export function main(argv) {
  const options = { repo: undefined, check: false, force: false, quiet: false };
  for (const arg of argv) {
    if (arg === "--check") options.check = true;
    else if (arg === "--force") options.force = true;
    else if (arg === "--quiet") options.quiet = true;
    else if (arg === "--help" || arg === "-h") {
      process.stdout.write(USAGE);
      return 0;
    } else if (arg.startsWith("-") || options.repo !== undefined) {
      process.stderr.write(`Unknown argument: ${arg}\n\n${USAGE}`);
      return 2;
    } else options.repo = arg;
  }
  const repo = path.resolve(options.repo ?? process.cwd());
  if (!fs.existsSync(repo) || !fs.statSync(repo).isDirectory()) {
    process.stderr.write(`Not a directory: ${repo}\n`);
    return 2;
  }

  const { changes, rules } = syncRules({ repo, check: options.check, force: options.force });
  const pending = changes.filter((change) => change.action !== "skip");
  const verbs = options.check
    ? { create: "missing", update: "out of date", delete: "stale" }
    : { create: "created", update: "updated", delete: "deleted" };
  for (const change of changes) {
    if (change.action === "skip") process.stderr.write(`skipped ${change.file}: ${change.reason}\n`);
    else if (options.check) process.stderr.write(`${verbs[change.action]}: ${change.file}\n`);
    else if (!options.quiet) process.stdout.write(`${verbs[change.action]} ${change.file}\n`);
  }
  if (options.check && pending.length > 0) {
    process.stderr.write(
      `${pending.length} file(s) out of sync with .cursor/rules. Run sync-agent-rules.mjs to fix.\n`,
    );
    return 1;
  }
  if (!options.quiet) {
    const summary = pending.length === 0 ? "in sync" : `${pending.length} file(s) changed`;
    process.stdout.write(`.claude/rules: ${summary} (${rules} Cursor rule(s))\n`);
  }
  return 0;
}

const invoked = process.argv[1] ? fs.realpathSync(process.argv[1]) : "";
if (invoked === fs.realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}
