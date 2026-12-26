// D1 compatibility test: the same slice, run against a REAL local D1 binding
// (wrangler's getPlatformProxy -> miniflare/workerd), not the SQLite stand-in.
//
// This file is ready but skipped while `wrangler` is not installed in the
// checkout, because installing it is a network download. The skip message says
// exactly what is missing. Once wrangler is available the test runs as-is:
//
//   npm test
//
// It uses slice/wrangler.slice.toml, a local-only config with a dummy database
// id: no account, no production database, no deploy.

import test, { after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { handleSliceRequest } from "../slice/handler.mjs";
import { createIdentity } from "../slice/identities.mjs";

const SCHEMA = readFileSync(new URL("../slice/schema.sql", import.meta.url), "utf8");
const CONFIG = new URL("../slice/wrangler.slice.toml", import.meta.url).pathname;
const NOW = "2026-12-26T18:00:00.000Z";
const TM = "d1-token-manager";
const TOKEN_A = "d1-token-a";
const TOKEN_B = "d1-token-b";

let env = null;
let dispose = null;
let unavailable = null;

try {
  const { getPlatformProxy } = await import("wrangler");
  const proxy = await getPlatformProxy({ configPath: CONFIG, persist: false });
  env = proxy.env;
  dispose = proxy.dispose;
  // D1's exec() cannot run a multi-line statement (it splits per line), so the
  // schema is applied statement by statement, the way `wrangler d1 execute
  // --file` does. This is the harness, not the slice: the SQL itself is unchanged.
  for (const statement of splitStatements(SCHEMA)) await env.DB.prepare(statement).run();
} catch (err) {
  unavailable = `${err && (err.code || err.name) ? err.code || err.name : "error"}: ${err && err.message ? err.message : String(err)}`;
}

after(async () => {
  if (dispose) await dispose();
});

const skip = unavailable ? `real local D1 unavailable — ${unavailable}` : false;

function splitStatements(sql) {
  const stripped = sql
    .split("\n")
    .map((line) => {
      const i = line.indexOf("--");
      return (i >= 0 ? line.slice(0, i) : line).trim();
    })
    .join("\n");
  return stripped.split(";").map((s) => s.trim()).filter(Boolean);
}

async function call(method, path, { token, body } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const request = new Request(`https://veeky.test${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const response = await handleSliceRequest(env, request, NOW);
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null, raw: text };
}

async function count(table) {
  const row = await env.DB.prepare(`SELECT count(*) AS n FROM ${table}`).first();
  return row.n;
}

test("the slice runs end to end on a real local D1 binding", { skip }, async () => {
  await createIdentity(env.DB, { id: "d1-m", name: "M", role: "manager", provider: "local", token: TM, createdAt: NOW });
  await createIdentity(env.DB, { id: "d1-a", name: "A", role: "executor", provider: "groq", token: TOKEN_A, createdAt: NOW });
  await createIdentity(env.DB, { id: "d1-b", name: "B", role: "reviewer", provider: "gemini", token: TOKEN_B, createdAt: NOW });

  const created = await call("POST", "/slice/assignments", {
    token: TM,
    body: { task_id: "d1-task-1", title: "سكريبت", owner_id: "d1-a", reviewer_id: "d1-b" },
  });
  assert.equal(created.status, 201, created.raw);
  const id = created.body.assignment.id;

  // attempt 1: acknowledged, delivered, rejected
  const ack1 = await call("POST", `/slice/assignments/${id}/ack`, { token: TOKEN_A, body: { attempt: 1, idempotency_key: "d1-ack-1" } });
  assert.equal(ack1.status, 200, ack1.raw);
  assert.equal(ack1.body.attempt, 1);

  const del1 = await call("POST", `/slice/assignments/${id}/deliver`, {
    token: TOKEN_A,
    body: { claim_id: ack1.body.claim_id, attempt: 1, title: "سكريبت", content: "نسخة 1", idempotency_key: "d1-1" },
  });
  assert.equal(del1.status, 201, del1.raw);

  // a retry with the same key must not create a second artifact on real D1 either
  const retry = await call("POST", `/slice/assignments/${id}/deliver`, {
    token: TOKEN_A,
    body: { claim_id: ack1.body.claim_id, attempt: 1, title: "سكريبت", content: "نسخة 1", idempotency_key: "d1-1" },
  });
  assert.equal(retry.status, 200, retry.raw);
  assert.equal(retry.body.replayed, true);
  assert.equal(retry.body.artifact.id, del1.body.artifact.id);
  assert.equal(await count("slice_artifacts"), 1);

  const rej = await call("POST", `/slice/assignments/${id}/review`, {
    token: TOKEN_B,
    body: { verdict: "rejected", reason: "ناقص", artifact_id: del1.body.artifact.id, idempotency_key: "d1-r1" },
  });
  assert.equal(rej.status, 200, rej.raw);
  assert.equal(rej.body.status, "rejected");
  assert.equal(rej.body.final, false);

  // attempt 2: new claim, new delivery, approved
  const ack2 = await call("POST", `/slice/assignments/${id}/ack`, { token: TOKEN_A, body: { attempt: 2, idempotency_key: "d1-ack-2" } });
  assert.equal(ack2.status, 200, ack2.raw);
  assert.notEqual(ack2.body.claim_id, ack1.body.claim_id);
  const del2 = await call("POST", `/slice/assignments/${id}/deliver`, {
    token: TOKEN_A,
    body: { claim_id: ack2.body.claim_id, attempt: 2, title: "سكريبت", content: "نسخة 2", idempotency_key: "d1-2" },
  });
  assert.equal(del2.status, 201, del2.raw);
  assert.equal(del2.body.attempt, 2);

  const ok = await call("POST", `/slice/assignments/${id}/review`, {
    token: TOKEN_B,
    body: { verdict: "approved", reason: "تمام", artifact_id: del2.body.artifact.id, idempotency_key: "d1-r2" },
  });
  assert.equal(ok.status, 200, ok.raw);
  assert.equal(ok.body.status, "approved");
  assert.equal(ok.body.final, true);

  const read = await call("GET", `/slice/assignments/${id}`, { token: TOKEN_B });
  assert.equal(read.status, 200, read.raw);
  assert.deepEqual(
    read.body.events.map((e) => e.type),
    ["assigned", "acknowledged", "delivered", "review_rejected", "acknowledged", "delivered", "review_approved"]
  );
  assert.equal(await count("slice_events"), 7);
  assert.equal(await count("slice_artifacts"), 2);
  assert.equal(await count("slice_reviews"), 2);

  // the autoincrement seq and the timestamps come back from D1 the same way
  assert.deepEqual(read.body.events.map((e) => e.seq), [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(read.body.assignment.deliveries, 2);
  assert.equal(read.body.assignment.attempts_left, 1);
});
