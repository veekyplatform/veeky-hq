#!/usr/bin/env node
// Optional stdio adapter for MCP clients that cannot speak Streamable HTTP.
// It is a pipe: each JSON-RPC message on stdin is posted to the same /mcp
// endpoint over HTTP, and the answer is written to stdout. No extra power, no
// separate code path, and the token comes from the environment only.
//
//   SLICE_TOKEN=<identity token> SLICE_BASE=http://127.0.0.1:8789 node slice/mcp-stdio.mjs

import { createInterface } from "node:readline";

const BASE = (process.env.SLICE_BASE || "http://127.0.0.1:8789").replace(/\/+$/, "");
const TOKEN = process.env.SLICE_TOKEN;
if (!TOKEN) {
  console.error("SLICE_TOKEN is not set");
  process.exit(2);
}

const target = new URL(`${BASE}/mcp`);
if (target.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(target.hostname)) {
  console.error("stdio adapter requires a loopback HTTP endpoint");
  process.exit(2);
}
let version;
async function forward(message) {
  const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", accept: "application/json, text/event-stream" };
  if (version) headers["mcp-protocol-version"] = version;
  const response = await fetch(target, { method: "POST", headers, body: JSON.stringify(message), redirect: "error" });
  if (message?.id === undefined) return null;
  const text = await response.text();
  const payload = text ? JSON.parse(text) : null;
  if (message.method === "initialize") version = payload?.result?.protocolVersion;
  return payload?.jsonrpc === "2.0" ? payload : { jsonrpc: "2.0", id: message.id, error: { code: -32000, message: payload?.error || "transport_error" } };
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  const trimmed = line.trim();
  if (!trimmed) continue;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse_error" } }) + "\n");
    continue;
  }
  try {
    const answer = await forward(message);
    if (answer) process.stdout.write(JSON.stringify(answer) + "\n");
  } catch (err) {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message?.id ?? null, error: { code: -32603, message: "transport_error" } }) + "\n");
  }
}
