"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const LIB = path.join(__dirname, "doctor-lib.sh");

/** Runs a bash snippet with the lib sourced, in a fresh temp directory. */
function run(body, { args = [], env = {}, setup } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-lib-"));
  try {
    if (setup) setup(dir);
    const script = `set -u\n. "${LIB}"\n${body}\n`;
    const result = spawnSync("bash", ["-c", script, "doctor", ...args], {
      cwd: dir,
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: dir, ...env },
    });
    return { ...result, dir };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeExecutable(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode: 0o755 });
}

const MIXED = `
doctor_begin "Test doctor" "$@"
pass a.ok "A is fine"
warn b.warn "B is odd" "B description"
info c.info "C is a note"
fail d.bad "D is broken"
pass e.ok "E is fine" "E description" warn
doctor_finish
`;

test("counts results and exits 1 when a check failed", () => {
  const r = run(MIXED);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^Test doctor\n/);
  assert.match(r.stdout, /\[✓\] A is fine/);
  assert.match(r.stdout, /\[!\] B is odd/);
  assert.match(r.stdout, /\[i\] C is a note/);
  assert.match(r.stdout, /\[✗\] D is broken/);
  assert.match(r.stdout, /1 failure\(s\), 1 warning\(s\)\n$/);
  assert.equal(r.stderr, "");
});

test("warnings and infos alone exit 0", () => {
  const r = run(`
doctor_begin "Test doctor" "$@"
pass a.ok "fine"
warn b.warn "odd"
info c.info "note"
echo "counters=$DOCTOR_FAILURES/$DOCTOR_WARNINGS/$DOCTOR_INFOS/$DOCTOR_PASSED"
doctor_finish
`);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /counters=0\/1\/1\/1/);
  assert.match(r.stdout, /OK \(1 warning\(s\)\)\n$/);
});

test("--json prints only the report on stdout", () => {
  const r = run(MIXED, { args: ["--json"] });
  assert.equal(r.status, 1);
  const report = JSON.parse(r.stdout);
  assert.deepEqual(Object.keys(report), ["repoPath", "generatedAt", "results", "summary"]);
  assert.equal(report.repoPath, fs.realpathSync(os.tmpdir()) + path.sep + path.basename(r.dir));
  assert.match(report.generatedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.deepEqual(report.summary, { errors: 1, warnings: 1, infos: 1, passed: 2 });
  assert.deepEqual(report.results, [
    { id: "a.ok", description: "A is fine", severity: "error", passed: true, message: "A is fine" },
    { id: "b.warn", description: "B description", severity: "warn", passed: false, message: "B is odd" },
    { id: "c.info", description: "C is a note", severity: "info", passed: false, message: "C is a note" },
    { id: "d.bad", description: "D is broken", severity: "error", passed: false, message: "D is broken" },
    { id: "e.ok", description: "E description", severity: "warn", passed: true, message: "E is fine" },
  ]);
  assert.match(r.stderr, /Test doctor/);
  assert.match(r.stderr, /\[✗\] D is broken/);
});

test("JSON mode keeps other stdout output out of the report", () => {
  const r = run(
    `
doctor_begin "Test doctor" "$@"
echo "noise from a build tool"
pass a.ok "fine"
doctor_finish
`,
    { env: { DOCTOR_JSON: "1" } },
  );
  assert.equal(r.status, 0);
  assert.deepEqual(JSON.parse(r.stdout).summary, { errors: 0, warnings: 0, infos: 0, passed: 1 });
  assert.match(r.stderr, /noise from a build tool/);
});

test("JSON output escapes quotes, backslashes and control characters", () => {
  const r = run(
    `
doctor_begin "Test doctor" "$@"
fail x.esc $'say "hi" C:\\\\dir\\tline\\nnext\\001end'
doctor_finish
`,
    { args: ["--json"] },
  );
  assert.equal(JSON.parse(r.stdout).results[0].message, 'say "hi" C:\\dir\tline\nnextend');
});

test("an empty run reports no results", () => {
  const r = run(`doctor_begin "Empty" "$@"\ndoctor_finish`, { args: ["--json"] });
  assert.equal(r.status, 0);
  assert.deepEqual(JSON.parse(r.stdout).results, []);
});

test("doctor_begin strips --json and keeps the other arguments", () => {
  const r = run(
    `
doctor_begin "Test doctor" "$@"
set -- \${DOCTOR_ARGS[@]+"\${DOCTOR_ARGS[@]}"}
echo "args=$*"
`,
    { args: ["--full", "--json", "x y"] },
  );
  assert.match(r.stderr, /args=--full x y/);
});

test("doctor_detect_jdk prefers the JDK of the installed javac", () => {
  const setup = (dir) => {
    writeExecutable(path.join(dir, "jdk/bin/javac"), '#!/bin/sh\necho "javac 21.0.2"\n');
    writeExecutable(path.join(dir, "jdk/bin/java"), "#!/bin/sh\necho 'openjdk version \"21.0.2\" 2024-01-16' >&2\n");
    fs.mkdirSync(path.join(dir, "jre/bin"), { recursive: true });
  };
  const body = `
PATH="$PWD/jdk/bin:/usr/bin:/bin"
JAVA_HOME="$PWD/jre"
doctor_begin "JDK" "$@"
doctor_detect_jdk
echo "home=$JAVA_HOME"
doctor_check_jdk 17
doctor_check_jdk 11 --runtime custom.jdk
doctor_check_jdk 25 || echo "too-old"
doctor_finish
`;
  const r = run(body, { setup });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /home=.*\/jdk\n/);
  assert.match(r.stdout, /\[✓\] JDK 21 at .*\/jdk/);
  assert.match(r.stdout, /\[✓\] Java 21 runtime and Java 21 compiler/);
  assert.match(r.stdout, /\[✗\] JDK 25\+ required \(found compiler 21\)/);
  assert.match(r.stdout, /too-old/);
});

test("doctor_detect_jdk leaves a JAVA_HOME that has a compiler alone", () => {
  const setup = (dir) => {
    writeExecutable(path.join(dir, "jdk/bin/javac"), '#!/bin/sh\necho "javac 21.0.2"\n');
    writeExecutable(path.join(dir, "other/bin/javac"), '#!/bin/sh\necho "javac 17.0.1"\n');
  };
  const r = run(
    `PATH="$PWD/jdk/bin:/usr/bin:/bin"\nJAVA_HOME="$PWD/other"\ndoctor_detect_jdk\necho "home=$JAVA_HOME"\ndoctor_check_jdk 17`,
    { setup },
  );
  assert.match(r.stdout, /home=.*\/other\n/);
  assert.match(r.stdout, /\[✓\] JDK 17 at /);
});

test("doctor_check_jdk fails without a compiler", () => {
  const setup = (dir) => fs.mkdirSync(path.join(dir, "empty"));
  const r = run(`unset JAVA_HOME\nPATH="$PWD/empty"\ndoctor_check_jdk 17\necho "rc=$? failures=$DOCTOR_FAILURES"`, {
    setup,
  });
  assert.match(r.stdout, /\[✗\] JDK with javac missing/);
  assert.match(r.stdout, /rc=1 failures=1/);
});

test("doctor_check_gradle_wrapper needs an executable gradlew, the jar and the properties", () => {
  const body = `doctor_check_gradle_wrapper\necho "rc=$?"`;
  const complete = (dir) => {
    writeExecutable(path.join(dir, "gradlew"), "#!/bin/sh\n");
    fs.mkdirSync(path.join(dir, "gradle/wrapper"), { recursive: true });
    fs.writeFileSync(path.join(dir, "gradle/wrapper/gradle-wrapper.jar"), "");
    fs.writeFileSync(path.join(dir, "gradle/wrapper/gradle-wrapper.properties"), "");
  };
  assert.match(run(body, { setup: complete }).stdout, /\[✓\] Executable Gradle wrapper is present\nrc=0/);
  const notExecutable = (dir) => {
    complete(dir);
    fs.chmodSync(path.join(dir, "gradlew"), 0o644);
  };
  assert.match(run(body, { setup: notExecutable }).stdout, /\[✗\] Gradle wrapper incomplete.*\nrc=1/);
  assert.match(run(body).stdout, /\[✗\] Gradle wrapper incomplete.*\nrc=1/);
});

test("doctor_check_node compares the major version", () => {
  const fakeNode = (version) => (dir) =>
    writeExecutable(
      path.join(dir, "bin/node"),
      `#!/bin/sh\nif [ "$1" = "-v" ]; then echo "v${version}"; else echo "${version.split(".")[0]}"; fi\n`,
    );
  const body = `PATH="$PWD/bin:/usr/bin:/bin"\ndoctor_check_node 20\necho "rc=$?"`;
  assert.match(run(body, { setup: fakeNode("22.3.0") }).stdout, /\[✓\] Node v22\.3\.0\nrc=0/);
  assert.match(run(body, { setup: fakeNode("18.19.1") }).stdout, /\[✗\] Node 20\+ required \(found v18\.19\.1\)\nrc=1/);
  const none = (dir) => fs.mkdirSync(path.join(dir, "bin"));
  assert.match(
    run(`PATH="$PWD/bin"\ndoctor_check_node 20\necho "rc=$?"`, { setup: none }).stdout,
    /\[✗\] Node\.js missing\nrc=1/,
  );
});
