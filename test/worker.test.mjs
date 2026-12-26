// The real Worker module, driven directly: MCP over Streamable HTTP, the HTTP
// API on the same Worker, auth and roles, body and rate limits, token rotation,
// and D1 data surviving a restart.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, readFileSync as read } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import worker from "../slice/worker/index.mjs";
import staging from "../slice/worker/staging.mjs";
import { makeD1, makeD1File } from "../slice/local-d1.mjs";
import { createIdentity, hashToken } from "../slice/identities.mjs";
import { resetLimits } from "../slice/limits.mjs";

const run = promisify(execFile);
const SCHEMA = readFileSync(new URL("../slice/schema.sql", import.meta.url), "utf8");
const ADMIN = new URL("../slice/identity-admin.mjs", import.meta.url).pathname;
const NOW = "2026-12-26T18:00:00.000Z";

const TM = "w-token-manager";
const TA = "w-token-a";
const TB = "w-token-b";
const MASTER = "dummy-master-not-a-credential";

async function world(extra = {}) {
  resetLimits();
  const env = { DB: makeD1(SCHEMA), SLICE_MODE: "local", MCP_MASTER_TOKEN: MASTER, ...extra };
  await createIdentity(env.DB, { id: "mgr", name: "M", role: "manager", provider: "local", token: TM, createdAt: NOW });
  await createIdentity(env.DB, { id: "ida-a", name: "A", role: "executor", provider: "groq", token: TA, createdAt: NOW });
  await createIdentity(env.DB, { id: "ida-b", name: "B", role: "reviewer", provider: "gemini", token: TB, createdAt: NOW });
  return env;
}

async function call(env, path, { token, method = "POST", body, extraHeaders = {} } = {}) {
  const headers = { ...extraHeaders };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await worker.fetch(new Request(`https://slice.test${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env);
  const text = await response.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = { raw: text };
  }
  return { status: response.status, body: parsed, headers: response.headers };
}

function rpc(id, method, params) {
  return { jsonrpc: "2.0", id, method, params };
}

async function tool(env, token, name, args) {
  const res = await call(env, "/mcp", { token, body: rpc(1, "tools/call", { name, arguments: args }) });
  const text = res.body.result.content[0].text;
  return { status: res.status, isError: res.body.result.isError, data: JSON.parse(text) };
}

/* ------------------------------ MCP surface ------------------------------- */

test("a full MCP client path: initialize, tools/list, then manager, A and B", async () => {
  const env = await world();

  const init = await call(env, "/mcp", { token: TM, body: rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }) });
  assert.equal(init.status, 200);
  assert.equal(init.body.result.protocolVersion, "2025-06-18");
  assert.equal(init.body.result.serverInfo.name, "veeky-slice");
  assert.equal(init.headers.get("mcp-session-id"), null);

  const list = await call(env, "/mcp", { token: TM, body: rpc(2, "tools/list") });
  assert.deepEqual(list.body.result.tools.map((t) => t.name), ["create", "inbox", "ack", "deliver", "review", "status"]);

  const created = await tool(env, TM, "create", { task_id: "mcp-1", title: "سكريبت", brief: "٣٠ ثانية", owner_id: "ida-a", reviewer_id: "ida-b" });
  assert.equal(created.isError, false);
  assert.equal(created.data.assignment.created_by, "mgr");
  const id = created.data.assignment.id;

  const inbox = await tool(env, TA, "inbox", {});
  assert.equal(inbox.data.assignments[0].next_action, "ack");

  const ack = await tool(env, TA, "ack", { id, attempt: 1, idempotency_key: "a1" });
  assert.equal(ack.isError, false);

  const del = await tool(env, TA, "deliver", { id, claim_id: ack.data.claim_id, attempt: 1, title: "t", content: "c", idempotency_key: "d1" });
  assert.equal(del.isError, false);

  const rev = await tool(env, TB, "review", { id, artifact_id: del.data.artifact.id, attempt: 1, verdict: "approved", reason: "ok", idempotency_key: "r1" });
  assert.equal(rev.isError, false);
  assert.equal(rev.data.status, "approved");

  const status = await tool(env, TB, "status", { id });
  assert.deepEqual(status.data.events.map((e) => e.type), ["assigned", "acknowledged", "delivered", "review_approved"]);
});

test("MCP refuses a master token, a missing token, and an unknown tool", async () => {
  const env = await world();

  const master = await call(env, "/mcp", { token: MASTER, body: rpc(1, "tools/list") });
  assert.equal(master.status, 403);
  assert.equal(master.body.error, "master_token_not_allowed");

  const none = await call(env, "/mcp", { body: rpc(1, "tools/list") });
  assert.equal(none.status, 401);

  const unknown = await call(env, "/mcp", { token: TM, body: rpc(1, "tools/call", { name: "admin", arguments: {} }) });
  assert.equal(unknown.body.error.code, -32602);

  const get = await call(env, "/mcp", { token: TM, method: "GET" });
  assert.equal(get.status, 405);
});

/* --------------------------- auth and roles ------------------------------- */

test("a revoked token is refused and a role cannot do another role's job", async () => {
  const env = await world();
  const created = await tool(env, TM, "create", { task_id: "t", title: "x", owner_id: "ida-a", reviewer_id: "ida-b" });
  const id = created.data.assignment.id;

  // A is an executor: create is refused server-side, inside MCP too
  const wrongRole = await tool(env, TA, "create", { task_id: "t2", title: "x", owner_id: "ida-a", reviewer_id: "ida-b" });
  assert.equal(wrongRole.isError, true);
  assert.equal(wrongRole.data.error, "manager_required");

  // B is a reviewer: it cannot deliver
  const ack = await tool(env, TA, "ack", { id, attempt: 1, idempotency_key: "a1" });
  const bDeliver = await tool(env, TB, "deliver", { id, claim_id: ack.data.claim_id, attempt: 1, title: "t", content: "c", idempotency_key: "d" });
  assert.equal(bDeliver.isError, true);
  assert.equal(bDeliver.data.error, "missing_scope");

  // revoke A: the same token stops working immediately, on MCP and on HTTP
  await env.DB.prepare("UPDATE slice_identities SET active=0 WHERE id='ida-a'").bind().run();
  const revokedMcp = await call(env, "/mcp", { token: TA, body: rpc(1, "tools/list") });
  assert.equal(revokedMcp.status, 401);
  const revokedHttp = await call(env, "/slice/assignments", { token: TA, method: "GET" });
  assert.equal(revokedHttp.status, 401);
});

test("no identity data leaks through MCP", async () => {
  const env = await world();
  const res = await tool(env, TM, "status", { id: "nope" });
  assert.equal(res.data.error, "assignment_not_found");
  const inbox = await tool(env, TA, "inbox", {});
  const raw = JSON.stringify(inbox.data);
  assert.ok(!raw.includes(TM) && !raw.includes(TB) && !raw.includes("token_hash"));
  const list = await call(env, "/slice/identities", { token: TM, method: "GET" });
  assert.ok(!list.rawText && !JSON.stringify(list.body).includes(TA));
});

/* ------------------------- body and rate limits --------------------------- */

test("an oversized body is refused before it reaches the handler", async () => {
  const env = await world();
  const big = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "status", arguments: { id: "x", pad: "a".repeat(300 * 1024) } } });
  const headers = { authorization: `Bearer ${TM}`, "content-type": "application/json" };
  const response = await worker.fetch(new Request("https://slice.test/mcp", { method: "POST", headers, body: big }), env);
  assert.equal(response.status, 413);
  const body = await response.json();
  assert.equal(body.error, "body_too_large");

  const bigSlice = JSON.stringify({ title: "t", content: "a".repeat(70 * 1024) });
  const response2 = await worker.fetch(
    new Request("https://slice.test/slice/assignments/x/deliver", { method: "POST", headers, body: bigSlice }),
    env
  );
  assert.equal(response2.status, 413);
});

test("the rate limit answers 429 with a retry hint", async () => {
  const env = await world();
  const headers = { authorization: `Bearer ${TB}`, "content-type": "application/json" };
  let last = null;
  for (let i = 0; i < 61; i += 1) {
    const response = await worker.fetch(
      new Request("https://slice.test/slice/assignments/x/ack", { method: "POST", headers, body: JSON.stringify({ attempt: 1, idempotency_key: `k${i}` }) }),
      env
    );
    last = response;
  }
  assert.equal(last.status, 429);
  const body = await last.json();
  assert.equal(body.error, "rate_limited");
  assert.ok(body.retry_after_seconds > 0 && body.retry_after_seconds <= 60);

  // reads have their own budget, and A is untouched by B's storm
  const read = await call(env, "/slice/assignments", { token: TA, method: "GET" });
  assert.equal(read.status, 200);
});

/* ---------------------- rotation and persistence -------------------------- */

test("rotating a token keeps the identity id and its assignments", async () => {
  const dir = mkdtempSync(join(tmpdir(), "veeky-rot-"));
  const dbPath = join(dir, "slice.db");
  const out = join(dir, "a.token");

  await run(process.execPath, [ADMIN, "issue", "--db", dbPath, "--id", "ida-a", "--role", "executor", "--provider", "groq", "--out", out]);
  const first = read(out, "utf8");
  assert.equal(first.length, 48);

  const db = makeD1File(dbPath, SCHEMA);
  await createIdentity(db, { id: "mgr", name: "M", role: "manager", provider: "local", token: TM, createdAt: NOW });
  await createIdentity(db, { id: "ida-b", name: "B", role: "reviewer", provider: "gemini", token: TB, createdAt: NOW });
  const env = { DB: db, SLICE_MODE: "local" };
  const created = await tool(env, TM, "create", { task_id: "rot-1", title: "x", owner_id: "ida-a", reviewer_id: "ida-b" });
  const id = created.data.assignment.id;

  const rotatedPath = join(dir, "a-rotated.token");
  const rotated = await run(process.execPath, [ADMIN, "rotate", "--db", dbPath, "--id", "ida-a", "--out", rotatedPath]);
  assert.match(rotated.stdout, /rotated id=ida-a/);
  assert.ok(!rotated.stdout.includes(read(rotatedPath, "utf8"))); // the token is never printed

  const second = read(rotatedPath, "utf8");
  assert.notEqual(second, first);

  // the identity keeps its id, and the assignment still points at it
  const row = await db.prepare("SELECT id,active FROM slice_identities WHERE id='ida-a'").first();
  assert.equal(row.id, "ida-a");
  const after = await call(env, `/slice/assignments/${id}`, { token: second, method: "GET" });
  assert.equal(after.status, 200);
  assert.equal(after.body.assignment.owner_id, "ida-a");

  // the old token is dead, the new one works
  const oldToken = await call(env, "/slice/assignments", { token: first, method: "GET" });
  assert.equal(oldToken.status, 401);
  const newToken = await call(env, "/slice/assignments", { token: second, method: "GET" });
  assert.equal(newToken.status, 200);

  // and the hash in the database is the new token's, not the old one's
  const hashRow = await db.prepare("SELECT token_hash FROM slice_identities WHERE id='ida-a'").first();
  assert.equal(hashRow.token_hash, await hashToken(second));
});

test("D1 data survives a restart of the process", async () => {
  const dir = mkdtempSync(join(tmpdir(), "veeky-persist-"));
  const dbPath = join(dir, "slice.db");

  const first = makeD1File(dbPath, SCHEMA);
  const env1 = { DB: first, SLICE_MODE: "local" };
  await createIdentity(first, { id: "mgr", name: "M", role: "manager", provider: "local", token: TM, createdAt: NOW });
  await createIdentity(first, { id: "ida-a", name: "A", role: "executor", provider: "groq", token: TA, createdAt: NOW });
  await createIdentity(first, { id: "ida-b", name: "B", role: "reviewer", provider: "gemini", token: TB, createdAt: NOW });
  const created = await tool(env1, TM, "create", { task_id: "p-1", title: "x", owner_id: "ida-a", reviewer_id: "ida-b" });
  const id = created.data.assignment.id;
  const ack = await tool(env1, TA, "ack", { id, attempt: 1, idempotency_key: "a1" });
  await tool(env1, TA, "deliver", { id, claim_id: ack.data.claim_id, attempt: 1, title: "t", content: "c", idempotency_key: "d1" });

  // close and reopen, the way a new process would
  const reopened = makeD1File(dbPath);
  const env2 = { DB: reopened, SLICE_MODE: "local" };
  const after = await call(env2, `/slice/assignments/${id}`, { token: TB, method: "GET" });
  assert.equal(after.status, 200);
  assert.equal(after.body.assignment.status, "delivered");
  assert.deepEqual(after.body.events.map((e) => e.type), ["assigned", "acknowledged", "delivered"]);
  const tokens = await reopened.prepare("SELECT count(*) AS n FROM slice_identities").first();
  assert.equal(tokens.n, 3);
});


test("MCP negotiates the supported version and validates post-initialization version headers", async () => {
  const env = await world();
  const params = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } };
  for (const requested of ["2025-06-18", "2025-11-25"]) {
    const init = await call(env, "/mcp", { token: TM, body: rpc(1, "initialize", { ...params, protocolVersion: requested }) });
    assert.equal(init.body.result.protocolVersion, "2025-06-18");
  }
  const unsupported = await call(env, "/mcp", { token: TM, body: rpc(1, "tools/list"), extraHeaders: { "mcp-protocol-version": "2025-11-25" } });
  assert.equal(unsupported.status, 400);
  assert.equal(unsupported.body.error.message, "unsupported_protocol_version");
  const invalidInit = await call(env, "/mcp", { token: TM, body: rpc(1, "initialize", { protocolVersion: false }) });
  assert.equal(invalidInit.body.error.code, -32602);
});

test("MCP allows absent or same origin, rejects foreign and null origins, validates inputs", async () => {
  const env = await world();
  for (const origin of ["https://unrelated.invalid", "null"]) {
    const bad = await call(env, "/mcp", { token: TM, body: rpc(1, "tools/list"), extraHeaders: { origin } });
    assert.equal(bad.status, 403);
    assert.equal(bad.body.error.message, "origin_not_allowed");
  }
  const same = await call(env, "/mcp", { token: TM, body: rpc(1, "tools/list"), extraHeaders: { origin: "https://slice.test" } });
  assert.equal(same.status, 200);
  for (const args of [[], null, { id: 32 }, { id: "missing", unexpected: true }]) {
    const bad = await call(env, "/mcp", { token: TM, body: rpc(1, "tools/call", { name: "status", arguments: args }) });
    assert.equal(bad.body.error.code, -32602);
  }
  const invalidRpc = await call(env, "/mcp", { token: TM, body: { method: "tools/list" } });
  assert.equal(invalidRpc.status, 400);
});

test("staging refuses a default DB, wrong origin, missing marker and mismatched marker before assignment access", async () => {
  const { DB } = await world();
  const marker = "veeky-staging:local-fixture-marker-for-tests";
  const env = { SLICE_MODE: "staging", STAGING_ORIGIN: "https://staging.test", STAGING_DB: DB, STAGING_DB_MARKER: marker };
  const req = (origin = env.STAGING_ORIGIN) => new Request(`${origin}/slice/assignments`, { headers: { authorization: `Bearer ${TM}` } });
  assert.equal((await staging.fetch(req(), { ...env, DB })).status, 503);
  assert.equal((await staging.fetch(req("http://staging.test"), env)).status, 503);
  assert.equal((await staging.fetch(req("https://wrong.test"), env)).status, 503);
  assert.equal((await staging.fetch(req(), env)).status, 503);
  await DB.exec("CREATE TABLE slice_staging_guard (slot INTEGER PRIMARY KEY, marker TEXT NOT NULL)");
  await DB.prepare("INSERT INTO slice_staging_guard VALUES (1, ?)").bind(marker).run();
  assert.equal((await staging.fetch(req(), { ...env, STAGING_DB_MARKER: `${marker}-other` })).status, 503);
  assert.equal((await staging.fetch(req(), env)).status, 200);
});
