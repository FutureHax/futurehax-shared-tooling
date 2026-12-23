"use strict";

const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync, spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function tempRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-tooling-"));
  roots.push(root);
  return root;
}

function git(cwd, ...args) {
  const identity = ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false"];
  return execFileSync("git", [...identity, ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function write(file, text, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, mode ? { mode } : undefined);
}

function commit(repo, files, message) {
  for (const [name, text] of Object.entries(files)) write(path.join(repo, name), text);
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", message);
  return git(repo, "rev-parse", "HEAD");
}

function originAndCheckout(root, files) {
  const origin = path.join(root, "origin");
  fs.mkdirSync(origin);
  git(origin, "init", "-q", "-b", "main");
  const first = commit(origin, files, "first");
  const checkout = path.join(root, "checkout");
  git(root, "clone", "-q", origin, checkout);
  return { origin, checkout, first };
}

/** Stubs record their calls. The smoke stub fails when the live commit contains a "broken" file. */
function deployFixture({ waitUnit = "-", upstream = "-" } = {}) {
  const root = tempRoot();
  const bin = path.join(root, "bin");
  const calls = path.join(root, "calls");
  const repos = originAndCheckout(root, {
    "package.json": "{}",
    "package-lock.json": "one",
    ".gitignore": "node_modules/\n.env\n",
  });
  const smoke = path.join(root, "smoke.mjs");
  write(calls, "");
  write(
    smoke,
    `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(calls)}, "smoke " + process.argv.slice(2).join(" ") + "\\n");
process.exit(fs.existsSync(${JSON.stringify(path.join(repos.checkout, "broken"))}) ? 1 : 0);`,
  );
  const stub = (name, body) => write(path.join(bin, name), `#!/bin/bash\n${body}\n`, 0o755);
  fs.mkdirSync(bin);
  fs.symlinkSync(process.execPath, path.join(bin, "node"));
  stub(
    "sudo",
    `[[ -f "${root}/recreate" && ! -f "${repos.checkout}/cache.json" ]] && echo service > "${repos.checkout}/cache.json"; echo "$2 $3 $4" | sed 's#/usr/bin/##' >> "${calls}"; [[ ! -f "${root}/sudo-fails" ]]`,
  );
  stub("npm", `echo "npm $1" >> "${calls}"; mkdir -p node_modules; [[ ! -f npm-fails ]]`);
  write(path.join(root, "exec-start"), `{ argv[]=/usr/bin/xvfb-run ${bin}/node src/server.mjs ; }`);
  stub(
    "systemctl",
    `if [[ "$*" == *ExecStart* ]]; then cat "${root}/exec-start"; else cat "${root}/unit-state" 2>/dev/null || echo inactive; fi`,
  );
  stub("ssh", `echo "ssh \${*: -1}" >> "${calls}"; [[ ! -f "${root}/ssh-fails" ]]`);
  const conf = path.join(root, "servers.conf");
  write(conf, `# comment\ndemo ${repos.checkout} demo-unit 4200 ${upstream} ${bin} - ${waitUnit}\n`);
  const envFile = path.join(root, "env");
  write(envFile, upstream === "-" ? "" : "REFRESH_SSH_TARGET=proxy\nREFRESH_SSH_KEY=/dev/null\n");

  return {
    ...repos,
    root,
    run(args, env = {}) {
      return spawnSync("bash", [path.join(__dirname, "mcp-deploy.sh"), ...args], {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          MCP_DEPLOY_CONF: conf,
          MCP_DEPLOY_ENV: envFile,
          MCP_DEPLOY_SMOKE: smoke,
          MCP_DEPLOY_STATE: path.join(root, "state"),
          MCP_DEPLOY_BUSY_WAIT: "0",
          MCP_DEPLOY_LOCK_WAIT: "1",
          ...env,
        },
      });
    },
    calls: () => fs.readFileSync(calls, "utf8").trim().split("\n").filter(Boolean),
    clearCalls: () => fs.writeFileSync(calls, ""),
    head: () => git(repos.checkout, "rev-parse", "HEAD"),
  };
}

describe("mcp-deploy", () => {
  it("deploys a newer commit, and keeps untracked server files", () => {
    const f = deployFixture();
    write(path.join(f.checkout, ".env"), "SECRET=1");
    write(path.join(f.checkout, "notes.txt"), "keep");
    const next = commit(f.origin, { "a.txt": "a" }, "next");
    const result = f.run(["demo", next]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(f.head(), next);
    assert.deepEqual(
      f.calls().map((line) => line.split(" --")[0]),
      ["systemctl stop demo-unit", "npm ci", "systemctl restart demo-unit", "smoke"],
    );
    assert.equal(fs.readFileSync(path.join(f.checkout, ".env"), "utf8"), "SECRET=1");
    assert.equal(fs.readFileSync(path.join(f.checkout, "notes.txt"), "utf8"), "keep");
  });

  it("installs dependencies only when the lockfile changed", () => {
    const f = deployFixture();
    assert.equal(f.run(["demo", f.first]).status, 0);
    f.clearCalls();
    assert.equal(f.run(["demo", commit(f.origin, { "a.txt": "a" }, "code only")]).status, 0);
    assert.ok(!f.calls().includes("npm ci"));
    assert.equal(f.run(["demo", commit(f.origin, { "package-lock.json": "two" }, "deps")]).status, 0);
    assert.ok(f.calls().includes("npm ci"));
  });

  it("restores the previous commit when the new one is unhealthy", () => {
    const f = deployFixture();
    const result = f.run(["demo", commit(f.origin, { broken: "", "package-lock.json": "two" }, "bad")]);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(f.head(), f.first);
    assert.equal(f.calls().filter((line) => line === "npm ci").length, 2);
    assert.match(f.calls().at(-1), /^smoke/);
  });

  it("restores the previous commit when the install fails", () => {
    const f = deployFixture();
    const result = f.run(["demo", commit(f.origin, { "npm-fails": "" }, "bad install")]);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(f.head(), f.first);
  });

  it("reports when the rollback fails too", () => {
    const f = deployFixture();
    write(path.join(f.root, "sudo-fails"), "");
    const result = f.run(["demo", commit(f.origin, { "a.txt": "a" }, "next")]);
    assert.equal(result.status, 3);
    assert.match(result.stderr, /is down/);
  });

  it("can force a failure to rehearse a rollback", () => {
    const f = deployFixture();
    const next = commit(f.origin, { "a.txt": "a" }, "next");
    assert.equal(f.run(["demo", next], { MCP_DEPLOY_FORCE_FAIL: "1" }).status, 2);
    assert.equal(f.head(), f.first);
  });

  it("refuses edited tracked files and changes nothing", () => {
    const f = deployFixture();
    write(path.join(f.checkout, "package.json"), "edited on the server");
    const result = f.run(["demo", commit(f.origin, { "package.json": "new" }, "next")]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /edited on the server/);
    assert.equal(f.head(), f.first);
    assert.equal(fs.readFileSync(path.join(f.checkout, "package.json"), "utf8"), "edited on the server");
    assert.deepEqual(f.calls(), []);
  });

  it("never overwrites an ignored server file that a commit starts tracking", () => {
    const f = deployFixture();
    write(path.join(f.checkout, ".env"), "SECRET=1");
    write(path.join(f.origin, ".env"), "from the repo");
    git(f.origin, "add", "-f", ".env");
    const result = f.run(["demo", commit(f.origin, {}, "track .env")]);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(f.head(), f.first);
    assert.equal(fs.readFileSync(path.join(f.checkout, ".env"), "utf8"), "SECRET=1");
  });

  it("rolls back when a file the new commit dropped came back as an ignored one", () => {
    const f = deployFixture();
    const tracked = commit(f.origin, { "cache.json": "tracked" }, "track cache");
    assert.equal(f.run(["demo", tracked]).status, 0);
    git(f.origin, "rm", "-q", "cache.json");
    const next = commit(f.origin, { ".gitignore": "node_modules/\ncache.json\n", broken: "" }, "drop cache");
    // The service recreates the file while the new commit is live.
    write(path.join(f.root, "recreate"), "");
    const result = f.run(["demo", next]);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(f.head(), tracked);
    assert.equal(fs.readFileSync(path.join(f.checkout, "cache.json"), "utf8"), "tracked");
  });

  it("refuses a commit that is not on main", () => {
    const f = deployFixture();
    git(f.origin, "switch", "-qc", "feature");
    const result = f.run(["demo", commit(f.origin, { "a.txt": "a" }, "feature")]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /not on origin\/main/);
    assert.deepEqual(f.calls(), []);
  });

  it("refuses an older commit unless asked to roll back", () => {
    const f = deployFixture();
    const next = commit(f.origin, { "a.txt": "a" }, "next");
    assert.equal(f.run(["demo", next]).status, 0);
    assert.equal(f.run(["demo", f.first]).status, 1);
    assert.equal(f.head(), next);
    assert.equal(f.run(["demo", f.first, "--rollback"]).status, 0);
    assert.equal(f.head(), f.first);
  });

  it("refuses unknown servers, short hashes and unsafe names", () => {
    const f = deployFixture();
    for (const args of [
      ["other", f.first],
      ["demo", f.first.slice(0, 7)],
      ["../demo", f.first],
      ["demo", "main"],
      [],
    ]) {
      assert.equal(f.run(args).status, 1, args.join(" "));
    }
    assert.deepEqual(f.calls(), []);
  });

  it("refuses while a job that shares the checkout is running", () => {
    const f = deployFixture({ waitUnit: "job.service" });
    write(path.join(f.root, "unit-state"), "activating");
    const result = f.run(["demo", f.first]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /still running/);
    assert.deepEqual(f.calls(), []);
  });

  it("refuses when the service runs a different node", () => {
    const f = deployFixture();
    write(path.join(f.root, "exec-start"), "{ argv[]=/usr/bin/node src/server.mjs ; }");
    const result = f.run(["demo", f.first]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /update its unit file first/);
    assert.deepEqual(f.calls(), []);
  });

  it("refreshes MCPProxy after a deploy and after a rollback", () => {
    const f = deployFixture({ upstream: "demo-upstream" });
    assert.equal(f.run(["demo", f.first]).status, 0);
    assert.equal(f.calls().at(-1), "ssh demo-upstream");
    f.clearCalls();
    assert.equal(f.run(["demo", commit(f.origin, { broken: "" }, "bad")]).status, 2);
    // Once, after the rollback: MCPProxy may have connected to the failed version.
    assert.equal(f.calls().filter((line) => line.startsWith("ssh")).length, 1);
    assert.equal(f.calls().at(-1), "ssh demo-upstream");
    write(path.join(f.root, "ssh-fails"), "");
    assert.equal(f.run(["demo", f.first]).status, 4);
  });
});

describe("vault-sync", () => {
  function vaultFixture() {
    const root = tempRoot();
    const repos = originAndCheckout(root, { "note.md": "one", ".obsidian/app.json": "{}" });
    const conf = path.join(root, "vaults.conf");
    write(conf, `vault ${repos.checkout}\n`);
    return {
      ...repos,
      root,
      run: (name = "vault") =>
        spawnSync("bash", [path.join(__dirname, "vault-sync.sh"), name], {
          encoding: "utf8",
          env: {
            ...process.env,
            HOME: path.join(root, "home"),
            VAULT_SYNC_CONF: conf,
            VAULT_SYNC_STATE: path.join(root, "state"),
            VAULT_SYNC_RETRY_DELAYS: "0 0",
          },
        }),
      read: (name) => fs.readFileSync(path.join(repos.checkout, name), "utf8"),
    };
  }

  it("updates the vault and keeps unrelated local edits", () => {
    const f = vaultFixture();
    write(path.join(f.checkout, ".obsidian/app.json"), "local");
    commit(f.origin, { "note.md": "two" }, "edit");
    const result = f.run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(f.read("note.md"), "two");
    assert.equal(f.read(".obsidian/app.json"), "local");
  });

  it("fails without overwriting a conflicting local edit, and does not retry", () => {
    const f = vaultFixture();
    write(path.join(f.checkout, "note.md"), "local");
    commit(f.origin, { "note.md": "two" }, "edit");
    const result = f.run();
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stderr, /Retrying/);
    assert.equal(f.read("note.md"), "local");
  });

  it("never overwrites an ignored file that a push starts tracking", () => {
    const f = vaultFixture();
    write(path.join(f.checkout, ".git/info/exclude"), "workspace.json\n");
    write(path.join(f.checkout, "workspace.json"), "local");
    commit(f.origin, { "workspace.json": "from the repo" }, "track workspace");
    assert.equal(f.run().status, 1);
    assert.equal(f.read("workspace.json"), "local");
  });

  it("finds filters such as git-lfs in ~/.local/bin", () => {
    const f = vaultFixture();
    const filter = path.join(f.root, "home/.local/bin/vault-filter");
    write(filter, "#!/bin/sh\nexec tr a-z A-Z\n");
    fs.chmodSync(filter, 0o755);
    git(f.checkout, "config", "filter.demo.smudge", "vault-filter");
    git(f.checkout, "config", "filter.demo.required", "true");
    commit(f.origin, { ".gitattributes": "*.bin filter=demo\n" }, "attributes");
    assert.equal(f.run().status, 0);
    commit(f.origin, { "map.bin": "big" }, "large file");
    const result = f.run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(f.read("map.bin"), "BIG");
  });

  it("retries network errors, then fails", () => {
    const f = vaultFixture();
    git(f.checkout, "remote", "set-url", "origin", "http://127.0.0.1:1/vault.git");
    const result = f.run();
    assert.equal(result.status, 1);
    assert.equal(result.stderr.match(/Retrying/g).length, 2);
    assert.match(result.stderr, /after 3 attempts/);
  });

  it("refuses a vault that is not listed", () => {
    assert.equal(vaultFixture().run("other").status, 1);
  });
});

describe("mcp-refresh", () => {
  function refresh(command, { held = 2, connected = true } = {}) {
    const root = tempRoot();
    const calls = path.join(root, "calls");
    const row = (pending) =>
      JSON.stringify([
        { name: "demo", connected, tool_count: 5, quarantine: { pending_count: pending, changed_count: 0 } },
      ]);
    write(path.join(root, "allow"), "demo\n");
    write(path.join(root, "list"), row(held));
    write(path.join(root, "approved"), row(0));
    write(
      path.join(root, ".local/bin/mcpproxy"),
      `#!/bin/bash
if [[ "$1 $2" == "upstream list" ]]; then cat "${root}/list"; exit; fi
echo "$*" >> "${calls}"
if [[ "$1 $2" == "tools approve" ]]; then cp "${root}/approved" "${root}/list"; fi
`,
      0o755,
    );
    const result = spawnSync("bash", [path.join(__dirname, "mcp-refresh.sh")], {
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: root,
        SSH_ORIGINAL_COMMAND: command,
        MCP_REFRESH_ALLOW: path.join(root, "allow"),
        MCP_REFRESH_POLL: "0.05",
        MCP_REFRESH_WAIT: "3",
      },
    });
    return { ...result, calls: fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n") : [] };
  }

  it("reconnects and approves held tools for an allowed upstream", () => {
    const result = refresh("demo");
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.calls, ["upstream restart demo", "tools approve --server demo --all"]);
  });

  it("does not approve when nothing is held", () => {
    assert.deepEqual(refresh("demo", { held: 0 }).calls, ["upstream restart demo"]);
  });

  it("fails when the upstream does not reconnect", () => {
    assert.equal(refresh("demo", { connected: false }).status, 1);
  });

  it("refuses other upstreams and anything that is not a plain name", () => {
    for (const command of ["github", "demo; id", "demo --all", "--all", ""]) {
      const result = refresh(command);
      assert.equal(result.status, 1, command);
      assert.deepEqual(result.calls, [], command);
    }
  });
});

describe("mcp-smoke", () => {
  async function smoke({ tools = [{ name: "a" }], stream = false, token } = {}) {
    const root = tempRoot();
    const server = http.createServer((req, res) => {
      if (token && req.headers.authorization !== `Bearer ${token}`) return res.writeHead(401).end();
      if (req.method === "DELETE") return res.writeHead(200).end();
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const { id, method } = JSON.parse(body);
        if (id === undefined) return res.writeHead(202).end();
        if (method !== "initialize" && req.headers["mcp-session-id"] !== "s1") return res.writeHead(400).end();
        const result = method === "initialize" ? { protocolVersion: "2025-03-26" } : { tools };
        const reply = JSON.stringify({ jsonrpc: "2.0", id, result });
        res.writeHead(200, {
          "content-type": stream ? "text/event-stream" : "application/json",
          "mcp-session-id": "s1",
        });
        res.end(stream ? `event: message\ndata: ${reply}\n\n` : reply);
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const args = [
      path.join(__dirname, "mcp-smoke.mjs"),
      "--url",
      `http://127.0.0.1:${server.address().port}/mcp`,
      "--timeout",
      "1",
    ];
    if (token) {
      write(path.join(root, "token"), `${token}\n`);
      args.push("--token-file", path.join(root, "token"));
    }
    const child = spawn(process.execPath, args);
    const status = await new Promise((resolve) => child.on("exit", resolve));
    server.closeAllConnections();
    server.close();
    return status;
  }

  it("passes on JSON and event-stream replies", async () => {
    assert.equal(await smoke(), 0);
    assert.equal(await smoke({ stream: true }), 0);
  });

  it("sends the bearer token", async () => {
    assert.equal(await smoke({ token: "abc" }), 0);
  });

  it("fails when the server lists no tools", async () => {
    assert.equal(await smoke({ tools: [] }), 1);
  });
});
