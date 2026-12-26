// Runs only on loopback with a disposable D1 and independently issued fixtures.
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../../", import.meta.url));
const wrangler = join(root, "node_modules/.bin/wrangler");
const config = join(root, "slice/wrangler.local.toml");
const admin = join(root, "slice/identity-admin.mjs");
const dir = await mkdtemp(join(tmpdir(), "veeky-worker-smoke-"));
const state = join(dir, "state");
const options = { cwd: root, env: { ...process.env, WRANGLER_SEND_METRICS: "false", WRANGLER_LOAD_DEV_VARS_FROM_DOT_ENV: "false" }, timeout: 20000 };
let worker;
let seq = 0;
const portProbe = createServer().listen(0, "127.0.0.1");
await once(portProbe, "listening");
const port = portProbe.address().port;
await new Promise((resolve) => portProbe.close(resolve));
const base = `http://127.0.0.1:${port}`;

async function start(localConfig = config) {
  worker = spawn(wrangler, ["dev", "--local", "--config", localConfig, "--persist-to", state, "--ip", "127.0.0.1", "--port", String(port), "--show-interactive-dev-session=false"], { ...options, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const child = worker;
  await new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => finish(new Error("Wrangler readiness timeout")), 20000);
    function finish(error) { clearTimeout(timer); error ? reject(error) : resolve(); }
    function handle(chunk) { output = (output + chunk).slice(-4000); if (output.includes("Ready on")) finish(); }
    child.stdout.on("data", handle);
    child.stderr.on("data", handle);
    child.once("exit", () => finish(new Error("Wrangler exited before readiness")));
    child.once("error", finish);
  });
}
async function stop() {
  if (!worker) return;
  const child = worker;
  worker = null;
  if (child.exitCode !== null || child.signalCode !== null) return;
  const ended = once(child, "exit");
  process.kill(-child.pid, "SIGTERM");
  const timeout = setTimeout(() => { try { process.kill(-child.pid, "SIGKILL"); } catch {} }, 4000);
  try { await ended; } finally { clearTimeout(timeout); }
}
async function credential(command, id, role, provider, suffix = "") {
  const path = join(dir, `${id}${suffix}.token`);
  const extra = command === "issue" ? ["--role", role, "--provider", provider] : [];
  const out = await run(process.execPath, [admin, command, "--state", state, "--id", id, "--out", path, ...extra], options);
  const token = await readFile(path, "utf8");
  assert.ok(!out.stdout.includes(token) && !out.stderr.includes(token));
  return token;
}
async function http(path, token, body, headers = {}, expected = 200) {
  const response = await fetch(base + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "error", signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, expected, path);
  const text = await response.text();
  return { data: text ? JSON.parse(text) : null, headers: response.headers };
}
function rpc(token, method, params, expected = 200, notification = false) {
  return http("/mcp", token, { jsonrpc: "2.0", ...(notification ? {} : { id: ++seq }), method, params }, {
    accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18",
  }, expected);
}
async function tool(token, name, args, status = 200) {
  const { data } = await rpc(token, "tools/call", { name, arguments: args });
  assert.equal(data.result._meta.http_status, status);
  assert.equal(data.result.isError, status >= 400);
  return JSON.parse(data.result.content[0].text);
}
const eventTypes = ["assigned", "acknowledged", "delivered", "review_approved"];
try {
  await run(wrangler, ["d1", "execute", "veeky-slice-local", "--local", "--config", config, "--persist-to", state, "--file", "slice/migrations/0001_slice.sql"], options);
  const manager = await credential("issue", "demo-manager", "manager", "local");
  const a = await credential("issue", "demo-a", "executor", "fixture-a");
  const b = await credential("issue", "demo-b", "reviewer", "fixture-b");
  await start();
  console.log("Started wrangler dev --local on loopback; isolated persistent D1");
  const clients = [];
  for (const token of [manager, a, b]) {
    const requested = [];
    const negotiatedHeaders = [];
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
      fetch: (url, init) => {
        const message = typeof init?.body === "string" ? JSON.parse(init.body) : null;
        if (message?.method === "initialize") requested.push(message.params.protocolVersion);
        if (message?.method === "tools/list") negotiatedHeaders.push(new Headers(init.headers).get("mcp-protocol-version"));
        return fetch(url, init);
      },
    });
    const client = new Client({ name: "official-sdk-smoke", version: "1" });
    await client.connect(transport);
    const list = await client.listTools();
    assert.deepEqual(list.tools.map((t) => t.name), ["create", "inbox", "ack", "deliver", "review", "status"]);
    assert.deepEqual(requested, [LATEST_PROTOCOL_VERSION]);
    assert.deepEqual(negotiatedHeaders, ["2025-06-18"]);
    clients.push(client);
  }
  console.log(`Official TypeScript MCP SDK: version ${LATEST_PROTOCOL_VERSION} requested, 2025-06-18 negotiated and used on later requests`);
  async function sdkTool(client, name, args, status = 200) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result._meta.http_status, status);
    assert.equal(result.isError, status >= 400);
    return JSON.parse(result.content[0].text);
  }
  const [managerSdk, executorSdk, reviewerSdk] = clients;
  const stdio = spawn(process.execPath, [join(root, "slice/mcp-stdio.mjs")], { env: { ...options.env, SLICE_TOKEN: a, SLICE_BASE: base }, stdio: ["pipe", "pipe", "inherit"] });
  let stdout = "";
  stdio.stdout.on("data", chunk => { stdout += chunk; });
  const stdioEnded = once(stdio, "close");
  stdio.stdin.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "stdio-smoke", version: "1" } } })}\n${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
  assert.equal((await stdioEnded)[0], 0);
  assert.equal(JSON.parse(stdout.trim().split("\n")[1]).result.tools.length, 6);
  console.log("Official SDK initialize and tools/list passed for manager, executor and reviewer; stdio adapter also passed");

  const input = { task_id: "demo", title: "Synthetic smoke", owner_id: "demo-a", reviewer_id: "demo-b" };
  const { assignment: { id } } = await sdkTool(managerSdk, "create", input, 201);
  const inbox = await sdkTool(executorSdk, "inbox", {});
  assert.equal(inbox.assignments[0].id, id);
  const { claim_id } = await sdkTool(executorSdk, "ack", { id, attempt: 1, idempotency_key: "a1" });
  const { artifact } = await sdkTool(executorSdk, "deliver", { id, claim_id, attempt: 1, title: "Fixture", content: "Synthetic data", idempotency_key: "d1" }, 201);
  assert.equal((await sdkTool(reviewerSdk, "inbox", {})).assignments[0].next_action, "review");
  assert.equal((await sdkTool(reviewerSdk, "review", { id, artifact_id: artifact.id, attempt: 1, verdict: "approved", idempotency_key: "r1" })).status, "approved");
  const tracked = await sdkTool(reviewerSdk, "status", { id });
  assert.deepEqual(tracked.events.map(e => e.type), eventTypes);
  const read = (await http(`/slice/assignments/${id}`, a)).data;
  assert.deepEqual(read, tracked);
  console.log("Manager -> A claim + deliver -> B approve; REST and MCP return the same four-event trail");

  await Promise.all(clients.map((client) => client.close()));
  assert.equal((await rpc("fixture-invalid", "tools/list", undefined, 401)).data.error, "unauthorized");
  assert.equal((await rpc("local-dummy-master-token-not-a-credential", "tools/list", undefined, 403)).data.error, "master_token_not_allowed");
  assert.equal((await tool(a, "create", input, 403)).error, "manager_required");
  assert.equal((await http("/slice/identities", a, undefined, {}, 403)).data.error, "manager_required");
  assert.equal((await http("/mcp", b, { jsonrpc: "2.0", id: 1, method: "tools/list", pad: "a".repeat(70_000) }, {}, 413)).data.error, "body_too_large");
  const rateBodies = await Promise.all(Array.from({ length: 64 }, async () => {
    const r = await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${a}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }), signal: AbortSignal.timeout(5000) });
    await r.text();
    return r.status === 429 && Number(r.headers.get("retry-after")) > 0;
  }));
  assert.ok(rateBodies.some(Boolean));
  console.log("Denied invalid and master credentials, wrong role, and identity listing; oversized requests returned 413 and rate-limited requests returned 429");

  await stop();
  const a2 = await credential("rotate", "demo-a", null, null, "-new");
  await run(process.execPath, [admin, "revoke", "--state", state, "--id", "demo-b"], options);
  const newEntry = join(dir, "updated-worker.mjs");
  const newConfig = join(dir, "updated-worker.toml");
  await writeFile(newEntry, `import previous from ${JSON.stringify(join(root, "slice/worker/index.mjs"))};\nexport default {async fetch(...args){const r = await previous.fetch(...args);const out = new Response(r.body,r);out.headers.set("x-smoke-code-version","2");return out;}};\n`);
  await writeFile(newConfig, (await readFile(config, "utf8")).replace('main = "worker/index.mjs"', `main = ${JSON.stringify(newEntry)}`));
  await start(newConfig);
  await rpc(b, "tools/list", undefined, 401);
  await rpc(a, "tools/list", undefined, 401);
  const newer = await http(`/slice/assignments/${id}`, a2);
  assert.equal(newer.headers.get("x-smoke-code-version"), "2");
  assert.equal(newer.data.assignment.owner_id, "demo-a");
  assert.deepEqual(newer.data, read);
  console.log("Restarted Worker; rotated credential preserves identity and assignment; old and revoked credentials denied");

  await stop();
  await start();
  const restored = await http(`/slice/assignments/${id}`, a2);
  assert.equal(restored.headers.get("x-smoke-code-version"), null);
  assert.deepEqual(restored.data, read);
  console.log("Local code-only rollback rehearsal: previous Worker code restored; entire D1 assignment and trail unchanged");
} finally {
  await stop();
  await rm(dir, { recursive: true, force: true });
}
