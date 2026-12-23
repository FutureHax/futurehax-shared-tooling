#!/usr/bin/env node
/**
 * Check a Streamable HTTP MCP server with a real handshake: initialize, then
 * tools/list. Passes when the server returns at least one tool.
 *
 * Usage: mcp-smoke.mjs --url http://127.0.0.1:4200/mcp [--token-file path] [--timeout seconds]
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    url: { type: "string" },
    "token-file": { type: "string" },
    timeout: { type: "string", default: "60" },
  },
});
if (!values.url) {
  console.error("Usage: mcp-smoke.mjs --url <mcp url> [--token-file path] [--timeout seconds]");
  process.exit(1);
}

const headers = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};
if (values["token-file"]) {
  headers.authorization = `Bearer ${readFileSync(values["token-file"], "utf8").trim()}`;
}

/** Read one JSON-RPC reply from a JSON or event-stream response. */
async function readReply(response, id) {
  const text = await response.text();
  const isStream = (response.headers.get("content-type") || "").includes("text/event-stream");
  const messages = isStream
    ? text
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [JSON.parse(text)];
  const reply = messages.find((message) => message.id === id);
  if (!reply) throw new Error(`no reply to request ${id}`);
  if (reply.error) throw new Error(reply.error.message);
  return reply.result;
}

async function post(body, extraHeaders = {}) {
  const response = await fetch(values.url, {
    method: "POST",
    headers: { ...headers, ...extraHeaders },
    body: JSON.stringify({ jsonrpc: "2.0", ...body }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status}`);
  }
  return response;
}

async function countTools() {
  const initialized = await post({
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "mcp-smoke", version: "1.0.0" },
    },
  });
  const { protocolVersion } = await readReply(initialized, 1);
  const session = { "mcp-protocol-version": protocolVersion };
  const sessionId = initialized.headers.get("mcp-session-id");
  if (sessionId) session["mcp-session-id"] = sessionId;
  try {
    await (await post({ method: "notifications/initialized" }, session)).text();
    const { tools } = await readReply(await post({ id: 2, method: "tools/list", params: {} }, session), 2);
    return tools.length;
  } finally {
    if (sessionId) {
      await fetch(values.url, {
        method: "DELETE",
        headers: { ...headers, ...session },
        signal: AbortSignal.timeout(5_000),
      }).catch(() => {});
    }
  }
}

const deadline = Date.now() + Number(values.timeout) * 1000;
let lastError;
do {
  try {
    const count = await countTools();
    if (count === 0) throw new Error("the server lists no tools");
    console.log(`Healthy: ${count} tools`);
    process.exit(0);
  } catch (error) {
    lastError = error;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
} while (Date.now() < deadline);
console.error(`Unhealthy: ${lastError.cause?.code || lastError.message}`);
process.exit(1);
