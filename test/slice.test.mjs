// Real tests for the isolated slice. The shipped handler runs against a real
// SQLite database through the mock D1 stand-in (with real batch/transaction
// semantics), so the SQL, the state machine and the rollback under test are the
// ones that ship.
//
// Success and failure paths for: identities and restricted access, recorded
// assignment (creator from the verified identity), ack/deliver bound to the
// claim+attempt, review bound to the artifact, event trail, idempotent retries,
// atomic batches with rollback, and races (concurrent, stale, fault injection).

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { makeD1 } from "../slice/local-d1.mjs";
import { createIdentity } from "../slice/identities.mjs";
import { handleSliceRequest } from "../slice/handler.mjs";

const SCHEMA = readFileSync(new URL("../slice/schema.sql", import.meta.url), "utf8");
const NOW = "2026-12-26T18:00:00.000Z";
const TM = "token-manager";
const TA = "token-identity-a";
const TB = "token-identity-b";
const TC = "token-identity-c";

async function world() {
  const db = makeD1(SCHEMA);
  const env = { DB: db };
  await createIdentity(db, { id: "mgr", name: "M", role: "manager", provider: "local", token: TM, createdAt: NOW });
  await createIdentity(db, { id: "ida-a", name: "A", role: "executor", provider: "groq", token: TA, createdAt: NOW });
  await createIdentity(db, { id: "ida-b", name: "B", role: "reviewer", provider: "gemini", token: TB, createdAt: NOW });
  return { db, env };
}

async function call(env, method, path, { token, body, hooks } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const request = new Request(`https://veeky.test${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const response = await handleSliceRequest(env, request, NOW, hooks);
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null, raw: text };
}

async function assigned(env, overrides = {}) {
  const res = await call(env, "POST", "/slice/assignments", {
    token: TM,
    body: { task_id: "task-1", title: "سكريبت ريل", brief: "٣٠ ثانية", owner_id: "ida-a", reviewer_id: "ida-b", ...overrides },
  });
  assert.equal(res.status, 201, res.raw);
  return res.body.assignment;
}

async function acked(env, id, attempt = 1, key = `ack-${attempt}`) {
  const res = await call(env, "POST", `/slice/assignments/${id}/ack`, { token: TA, body: { attempt, idempotency_key: key } });
  assert.equal(res.status, 200, res.raw);
  return res.body;
}

function ackCall(env, id, attempt, key, token = TA) {
  return call(env, "POST", `/slice/assignments/${id}/ack`, { token, body: { attempt, idempotency_key: key } });
}

async function delivered(env, id, claimId, attempt, extra = {}) {
  return call(env, "POST", `/slice/assignments/${id}/deliver`, {
    token: TA,
    body: { claim_id: claimId, attempt, title: "سكريبت", content: "نص المخرج", idempotency_key: "deliver-1", ...extra },
  });
}

async function reviewed(env, id, artifactId, verdict, extra = {}) {
  return call(env, "POST", `/slice/assignments/${id}/review`, {
    token: TB,
    body: { verdict, reason: verdict === "approved" ? "مطابق" : "ناقص", artifact_id: artifactId, idempotency_key: `review-${verdict}`, ...extra },
  });
}

async function count(db, table) {
  const row = await db.prepare(`SELECT count(*) AS n FROM ${table}`).first();
  return row.n;
}

/* ------------------------- 1. identities and access ----------------------- */

test("the identities are recorded independently and their tokens are never returned", async () => {
  const { env } = await world();
  const res = await call(env, "GET", "/slice/identities", { token: TM });
  assert.equal(res.status, 200);
  assert.equal(res.body.count, 3);
  const byRole = Object.fromEntries(res.body.identities.map((i) => [i.role, i]));
  assert.deepEqual(byRole.executor.scopes, ["assignment:read", "assignment:ack", "assignment:deliver"]);
  assert.deepEqual(byRole.reviewer.scopes, ["assignment:read", "assignment:review"]);
  assert.deepEqual(byRole.manager.scopes, ["assignment:read", "assignment:create"]);
  assert.notEqual(byRole.executor.provider, byRole.reviewer.provider);
  assert.ok(!res.raw.includes(TA) && !res.raw.includes(TB) && !res.raw.includes(TM) && !res.raw.includes("token_hash"));

  // only the manager may list identities
  assert.equal((await call(env, "GET", "/slice/identities", { token: TA })).status, 403);
});

test("access is restricted by scope and by ownership", async () => {
  const { db, env } = await world();
  await createIdentity(db, { id: "ida-c", name: "C", role: "executor", provider: "nvidia", token: TC, createdAt: NOW });
  const a = await assigned(env);

  assert.equal((await call(env, "GET", `/slice/assignments/${a.id}`)).status, 401);
  assert.equal((await call(env, "GET", `/slice/assignments/${a.id}`, { token: "nope" })).status, 401);

  const bAck = await call(env, "POST", `/slice/assignments/${a.id}/ack`, { token: TB });
  assert.equal(bAck.status, 403);
  assert.equal(bAck.body.error, "missing_scope");

  const bDeliver = await call(env, "POST", `/slice/assignments/${a.id}/deliver`, { token: TB, body: { claim_id: "x", attempt: 1, title: "t", content: "c", idempotency_key: "k" } });
  assert.equal(bDeliver.status, 403);
  assert.equal(bDeliver.body.error, "missing_scope");

  const ack = await acked(env, a.id);
  assert.equal((await delivered(env, a.id, ack.claim_id, 1)).status, 201);
  const aReview = await call(env, "POST", `/slice/assignments/${a.id}/review`, { token: TA, body: { verdict: "approved", artifact_id: "x", idempotency_key: "r" } });
  assert.equal(aReview.status, 403);
  assert.equal(aReview.body.error, "missing_scope");

  // another executor cannot act on, or read, an assignment it is not part of
  const foreign = await call(env, "POST", `/slice/assignments/${a.id}/ack`, { token: TC });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.body.error, "not_the_owner");
  const other = await assigned(env, { task_id: "task-2", owner_id: "ida-c" });
  const foreignRead = await call(env, "GET", `/slice/assignments/${other.id}`, { token: TA });
  assert.equal(foreignRead.status, 403);
  assert.equal(foreignRead.body.error, "not_your_assignment");

  // the manager can read, and so can A and B on their own assignment
  assert.equal((await call(env, "GET", `/slice/assignments/${a.id}`, { token: TM })).status, 200);
  assert.equal((await call(env, "GET", `/slice/assignments/${a.id}`, { token: TB })).status, 200);
});

test("an identity without the read scope cannot read an assignment", async () => {
  const { db, env } = await world();
  await createIdentity(db, { id: "ida-noread", name: "N", role: "executor", provider: "cohere", token: "token-noread", scopes: ["assignment:ack", "assignment:deliver"], createdAt: NOW });
  const a = await assigned(env);
  const res = await call(env, "GET", `/slice/assignments/${a.id}`, { token: "token-noread" });
  assert.equal(res.status, 403);
  assert.equal(res.body.error, "missing_scope");
});

/* --------------------------- 2. owner assignment -------------------------- */

test("the assignment records the owner and the verified creator, and a retried create does not duplicate it", async () => {
  const { db, env } = await world();
  const created = await assigned(env);

  assert.equal(created.owner_id, "ida-a");
  assert.equal(created.reviewer_id, "ida-b");
  assert.equal(created.created_by, "mgr"); // the manager identity, not the body
  assert.equal(created.brief, "٣٠ ثانية");
  assert.equal(created.deliveries, 0);

  // a created_by in the body is ignored
  const spoof = await call(env, "POST", "/slice/assignments", {
    token: TM,
    body: { task_id: "task-spoof", title: "x", owner_id: "ida-a", reviewer_id: "ida-b", created_by: "ida-a" },
  });
  assert.equal(spoof.status, 201);
  assert.equal(spoof.body.assignment.created_by, "mgr");

  const again = await call(env, "POST", "/slice/assignments", {
    token: TM,
    body: { task_id: "task-1", title: "سكريبت ريل", brief: "٣٠ ثانية", owner_id: "ida-a", reviewer_id: "ida-b" },
  });
  assert.equal(again.status, 200);
  assert.equal(again.body.replayed, true);
  assert.equal(again.body.assignment.id, created.id);
  assert.equal(await count(db, "slice_assignments"), 2); // task-1 + task-spoof
  assert.equal(await count(db, "slice_events"), 2);

  const clash = await call(env, "POST", "/slice/assignments", {
    token: TM,
    body: { task_id: "task-1", title: "حاجة تانية", owner_id: "ida-a", reviewer_id: "ida-b" },
  });
  assert.equal(clash.status, 409);
  assert.equal(clash.body.error, "task_already_assigned");

  const read = await call(env, "GET", `/slice/assignments/${created.id}`, { token: TA });
  assert.equal(read.body.events[0].type, "assigned");
  assert.equal(read.body.events[0].actor_id, "mgr");
  assert.equal(read.body.events[0].detail.owner_id, "ida-a");
});

test("a concurrent create is a replay or a 409, never a 500", async () => {
  const { db, env } = await world();
  const body = { task_id: "task-race", title: "سباق", owner_id: "ida-a", reviewer_id: "ida-b" };
  const results = await Promise.all([0, 1, 2, 3].map(() => call(env, "POST", "/slice/assignments", { token: TM, body })));
  const statuses = results.map((r) => r.status).sort();
  assert.deepEqual(statuses, [200, 200, 200, 201]);
  assert.equal(new Set(results.map((r) => r.body.assignment.id)).size, 1);
  assert.equal(await count(db, "slice_assignments"), 1);
  assert.equal(await count(db, "slice_events"), 1);
});

test("assignment validation: bad brief, same identity, same provider, wrong roles, non-manager", async () => {
  const { db, env } = await world();
  await createIdentity(db, { id: "ida-b2", name: "B2", role: "reviewer", provider: "groq", token: "tb2", createdAt: NOW });

  const badBrief = await call(env, "POST", "/slice/assignments", {
    token: TM,
    body: { task_id: "t", title: "x", brief: { nested: true }, owner_id: "ida-a", reviewer_id: "ida-b" },
  });
  assert.equal(badBrief.status, 400);
  assert.equal(badBrief.body.error, "bad_field");

  const longBrief = await call(env, "POST", "/slice/assignments", {
    token: TM,
    body: { task_id: "t", title: "x", brief: "ا".repeat(2001), owner_id: "ida-a", reviewer_id: "ida-b" },
  });
  assert.equal(longBrief.status, 400);

  const same = await call(env, "POST", "/slice/assignments", { token: TM, body: { task_id: "t", title: "x", owner_id: "ida-a", reviewer_id: "ida-a" } });
  assert.equal(same.body.error, "identities_must_differ");

  const sameProvider = await call(env, "POST", "/slice/assignments", { token: TM, body: { task_id: "t", title: "x", owner_id: "ida-a", reviewer_id: "ida-b2" } });
  assert.equal(sameProvider.status, 400);
  assert.equal(sameProvider.body.error, "reviewer_provider_must_differ");

  const notManager = await call(env, "POST", "/slice/assignments", { token: TA, body: { task_id: "t", title: "x", owner_id: "ida-a", reviewer_id: "ida-b" } });
  assert.equal(notManager.status, 403);
  assert.equal(notManager.body.error, "manager_required");

  const reviewerAsOwner = await call(env, "POST", "/slice/assignments", { token: TM, body: { task_id: "t", title: "x", owner_id: "ida-b", reviewer_id: "ida-a" } });
  assert.equal(reviewerAsOwner.body.error, "owner_must_be_executor");
});

/* ------------------- 3+4+5. ack, deliver, review, trail ------------------- */

test("A acknowledges, A delivers, B reviews, and the trail shows every transition", async () => {
  const { db, env } = await world();
  const a = await assigned(env);
  const ack = await acked(env, a.id);
  assert.equal(ack.status, "acknowledged");
  assert.match(ack.claim_id, /^claim-/);
  assert.equal(ack.attempt, 1);

  const del = await delivered(env, a.id, ack.claim_id, 1);
  assert.equal(del.status, 201, del.raw);
  assert.equal(del.body.artifact.attempt, 1);
  assert.equal(del.body.artifact.content, "نص المخرج");

  const rev = await reviewed(env, a.id, del.body.artifact.id, "approved");
  assert.equal(rev.status, 200, rev.raw);
  assert.equal(rev.body.status, "approved");
  assert.equal(rev.body.final, true);
  assert.equal(rev.body.review.artifact_id, del.body.artifact.id);

  const read = await call(env, "GET", `/slice/assignments/${a.id}`, { token: TB });
  assert.deepEqual(
    read.body.events.map((e) => [e.type, e.from_status, e.to_status, e.actor_id]),
    [
      ["assigned", null, "assigned", "mgr"],
      ["acknowledged", "assigned", "acknowledged", "ida-a"],
      ["delivered", "acknowledged", "delivered", "ida-a"],
      ["review_approved", "delivered", "approved", "ida-b"],
    ]
  );
  assert.equal(read.body.assignment.status, "approved");
  assert.equal(await count(db, "slice_events"), 4);
});

test("delivery is bound to the current claim and the expected attempt", async () => {
  const { env } = await world();
  const a = await assigned(env);
  const c1 = (await acked(env, a.id)).claim_id;

  const noClaim = await call(env, "POST", `/slice/assignments/${a.id}/deliver`, { token: TA, body: { attempt: 1, title: "t", content: "c", idempotency_key: "k" } });
  assert.equal(noClaim.status, 400);
  assert.equal(noClaim.body.error, "claim_required");

  const noAttempt = await call(env, "POST", `/slice/assignments/${a.id}/deliver`, { token: TA, body: { claim_id: c1, title: "t", content: "c", idempotency_key: "k" } });
  assert.equal(noAttempt.status, 400);
  assert.equal(noAttempt.body.error, "attempt_required");

  const wrongClaim = await delivered(env, a.id, "claim-made-up", 1);
  assert.equal(wrongClaim.status, 403);
  assert.equal(wrongClaim.body.error, "claim_mismatch");

  const wrongAttempt = await delivered(env, a.id, c1, 2);
  assert.equal(wrongAttempt.status, 409);
  assert.equal(wrongAttempt.body.error, "stale_attempt");

  assert.equal((await delivered(env, a.id, c1, 1)).status, 201);

  // a stale attempt cannot slip in after the delivery either
  const afterDelivery = await delivered(env, a.id, c1, 1, { idempotency_key: "k2" });
  assert.equal(afterDelivery.status, 409);
});

test("a review must name the artifact of the current attempt", async () => {
  const { env } = await world();
  const a = await assigned(env);
  const c1 = (await acked(env, a.id)).claim_id;
  const d1 = await delivered(env, a.id, c1, 1);
  await reviewed(env, a.id, d1.body.artifact.id, "rejected");

  const c2 = (await acked(env, a.id, 2)).claim_id;
  const d2 = await delivered(env, a.id, c2, 2, { idempotency_key: "d2" });
  assert.equal(d2.status, 201);

  // reviewing the first attempt's artifact while the second is pending is refused
  const stale = await reviewed(env, a.id, d1.body.artifact.id, "approved", { idempotency_key: "r-stale" });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error, "artifact_mismatch");
  assert.equal(stale.body.current_artifact_id, d2.body.artifact.id);

  const noArtifact = await call(env, "POST", `/slice/assignments/${a.id}/review`, { token: TB, body: { verdict: "approved", idempotency_key: "r-x" } });
  assert.equal(noArtifact.status, 400);
  assert.equal(noArtifact.body.error, "artifact_required");

  const wrongAttempt = await reviewed(env, a.id, d2.body.artifact.id, "approved", { attempt: 1, idempotency_key: "r-attempt" });
  assert.equal(wrongAttempt.status, 409);
  assert.equal(wrongAttempt.body.error, "stale_attempt");

  assert.equal((await reviewed(env, a.id, d2.body.artifact.id, "approved", { attempt: 2 })).status, 200);
});

test("rework: two more deliveries, each with its own claim and its own events, then rejected for good", async () => {
  const { db, env } = await world();
  const a = await assigned(env);
  const claims = [];

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const ack = await ackCall(env, a.id, attempt, `ack-${attempt}`);
    assert.equal(ack.status, 200, ack.raw);
    assert.equal(ack.body.attempt, attempt);
    claims.push(ack.body.claim_id);

    const del = await delivered(env, a.id, ack.body.claim_id, attempt, { idempotency_key: `deliver-${attempt}`, content: `نسخة ${attempt}` });
    assert.equal(del.status, 201, del.raw);

    const rev = await reviewed(env, a.id, del.body.artifact.id, "rejected", { idempotency_key: `review-${attempt}` });
    assert.equal(rev.status, 200, rev.raw);
    assert.equal(rev.body.final, attempt === 3);
  }

  assert.equal(new Set(claims).size, 3);
  assert.equal(await count(db, "slice_artifacts"), 3);
  assert.equal(await count(db, "slice_reviews"), 3);
  assert.equal(await count(db, "slice_events"), 10);

  const tooLate = await ackCall(env, a.id, 4, "ack-4");
  assert.equal(tooLate.status, 409);
  assert.equal(tooLate.body.error, "max_attempts_reached");
  const fourth = await delivered(env, a.id, claims[2], 4, { idempotency_key: "deliver-4" });
  assert.equal(fourth.status, 409);

  const read = await call(env, "GET", `/slice/assignments/${a.id}`, { token: TB });
  assert.equal(read.body.assignment.final, true);
  assert.equal(read.body.assignment.attempts_left, 0);
  assert.deepEqual(
    read.body.events.map((e) => [e.type, e.detail && e.detail.attempt]),
    [
      ["assigned", undefined],
      ["acknowledged", 1],
      ["delivered", 1],
      ["review_rejected", 1],
      ["acknowledged", 2],
      ["delivered", 2],
      ["review_rejected", 2],
      ["acknowledged", 3],
      ["delivered", 3],
      ["review_rejected", 3],
    ]
  );
  assert.deepEqual(read.body.events.filter((e) => e.type === "acknowledged").map((e) => e.detail.claim_id), claims);
});

/* ------------------------- 6. idempotent retries -------------------------- */

test("retries never run the work twice: same claim, same artifact, same review", async () => {
  const { db, env } = await world();
  const a = await assigned(env);

  const claims = [];
  for (let i = 0; i < 3; i += 1) claims.push((await acked(env, a.id)).claim_id);
  assert.equal(new Set(claims).size, 1);
  assert.equal(await count(db, "slice_events"), 2);

  const ids = [];
  for (let i = 0; i < 5; i += 1) {
    const res = await delivered(env, a.id, claims[0], 1);
    assert.ok(res.status === 201 || res.status === 200, res.raw);
    ids.push(res.body.artifact.id);
    if (i > 0) assert.equal(res.body.replayed, true);
  }
  assert.equal(new Set(ids).size, 1);
  assert.equal(await count(db, "slice_artifacts"), 1);
  assert.equal(await count(db, "slice_events"), 3);

  const reviews = [];
  for (let i = 0; i < 3; i += 1) {
    const res = await reviewed(env, a.id, ids[0], "approved");
    assert.equal(res.status, 200, res.raw);
    reviews.push(res.body.review.id);
  }
  assert.equal(new Set(reviews).size, 1);
  assert.equal(await count(db, "slice_reviews"), 1);
  assert.equal(await count(db, "slice_events"), 4);
});

test("the same key with a different payload is a conflict, not a second write", async () => {
  const { db, env } = await world();
  const a = await assigned(env);
  const c1 = (await acked(env, a.id)).claim_id;
  assert.equal((await delivered(env, a.id, c1, 1)).status, 201);

  const changed = await delivered(env, a.id, c1, 1, { content: "مخرج مختلف" });
  assert.equal(changed.status, 409);
  assert.equal(changed.body.error, "idempotency_conflict");
  assert.equal(await count(db, "slice_artifacts"), 1);
  assert.equal(await count(db, "slice_events"), 3);
});

test("a retried delivery replays its original result even after the assignment moved on", async () => {
  const { env } = await world();
  const a = await assigned(env);
  const c1 = (await acked(env, a.id)).claim_id;
  const d1 = await delivered(env, a.id, c1, 1);
  await reviewed(env, a.id, d1.body.artifact.id, "rejected");
  const c2 = (await acked(env, a.id)).claim_id;
  await delivered(env, a.id, c2, 2, { idempotency_key: "d2" });
  await reviewed(env, a.id, (await call(env, "GET", `/slice/assignments/${a.id}`, { token: TA })).body.artifact.id, "approved", { idempotency_key: "r2" });

  // attempt 1's key, replayed while the assignment is approved
  const replay = await delivered(env, a.id, c1, 1);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.replayed, true);
  assert.equal(replay.body.artifact.id, d1.body.artifact.id);
  assert.equal(replay.body.artifact.attempt, 1);
});

/* --------------------------- 7. atomicity -------------------------------- */

test("a failed step rolls the whole batch back: no half write", async () => {
  const { db, env } = await world();
  const a = await assigned(env);
  const c1 = (await acked(env, a.id)).claim_id;
  const before = {
    events: await count(db, "slice_events"),
    artifacts: await count(db, "slice_artifacts"),
    idem: await count(db, "slice_idempotency"),
  };

  // fault injection: the event statement of the delivery batch is broken
  const hooks = {
    batch(statements) {
      const copy = statements.slice();
      copy[copy.length - 1] = { sql: "INSERT INTO slice_events (no_such_column) VALUES (?)", args: ["x"] };
      return copy;
    },
  };
  const failed = await call(env, "POST", `/slice/assignments/${a.id}/deliver`, {
    token: TA,
    hooks,
    body: { claim_id: c1, attempt: 1, title: "t", content: "c", idempotency_key: "k1" },
  });
  assert.equal(failed.status, 500);
  assert.equal(failed.body.error, "internal_error");
  assert.ok(failed.body.request_id);
  assert.equal(failed.body.message, undefined); // no internal detail leaked
  assert.ok(!failed.raw.includes("no_such_column"));
  assert.ok(!failed.raw.includes("SQL"));

  const after = {
    events: await count(db, "slice_events"),
    artifacts: await count(db, "slice_artifacts"),
    idem: await count(db, "slice_idempotency"),
  };
  assert.deepEqual(after, before);

  const assignment = await call(env, "GET", `/slice/assignments/${a.id}`, { token: TA });
  assert.equal(assignment.body.assignment.status, "acknowledged");
  assert.equal(assignment.body.assignment.artifact_id, null);
  assert.equal(assignment.body.assignment.deliveries, 0);

  // and the same request goes through once the fault is gone
  assert.equal((await delivered(env, a.id, c1, 1)).status, 201);
});

/* ----------------------------- 8. races ---------------------------------- */

test("a race on delivery: one artifact, one event, the loser writes nothing", async () => {
  const { db, env } = await world();
  const a = await assigned(env);
  const c1 = (await acked(env, a.id)).claim_id;

  const results = await Promise.all([0, 1, 2, 3].map(() => delivered(env, a.id, c1, 1)));
  assert.ok(results.every((r) => r.status === 200 || r.status === 201), JSON.stringify(results.map((r) => [r.status, r.body.error])));
  assert.equal(new Set(results.map((r) => r.body.artifact.id)).size, 1);
  assert.equal(await count(db, "slice_artifacts"), 1);
  assert.equal(await count(db, "slice_events"), 3);
  assert.equal(await count(db, "slice_idempotency"), 2); // the ACK reservation + the delivery reservation

  // two different keys racing in the same attempt: one wins, the other is refused
  const a2 = await assigned(env, { task_id: "task-2" });
  const c = (await acked(env, a2.id)).claim_id;
  const twoKeys = await Promise.all([
    delivered(env, a2.id, c, 1, { idempotency_key: "x1" }),
    delivered(env, a2.id, c, 1, { idempotency_key: "x2" }),
  ]);
  assert.equal(twoKeys.filter((r) => r.status === 201).length, 1);
  assert.equal(twoKeys.filter((r) => r.status === 409).length, 1);
  assert.equal(await count(db, "slice_artifacts"), 2);
});

test("a race on ACK: one claim, one event", async () => {
  const { db, env } = await world();
  const a = await assigned(env);
  const results = await Promise.all([0, 1, 2, 3].map(() => ackCall(env, a.id, 1, "ack-race")));
  assert.ok(results.every((r) => r.status === 200), JSON.stringify(results.map((r) => r.status)));
  assert.equal(new Set(results.map((r) => r.body.claim_id)).size, 1);
  assert.equal(await count(db, "slice_events"), 2); // assigned + acknowledged
});

test("a race on the rework ACK and delivery after a rejection", async () => {
  const { db, env } = await world();
  const a = await assigned(env);
  const c1 = (await acked(env, a.id)).claim_id;
  const d1 = await delivered(env, a.id, c1, 1);
  await reviewed(env, a.id, d1.body.artifact.id, "rejected");

  const acks = await Promise.all([0, 1, 2].map(() => ackCall(env, a.id, 2, "ack-r2")));
  assert.ok(acks.every((r) => r.status === 200));
  const claim2 = acks[0].body.claim_id;
  assert.equal(new Set(acks.map((r) => r.body.claim_id)).size, 1);
  assert.notEqual(claim2, c1);

  const dels = await Promise.all([0, 1, 2].map(() => delivered(env, a.id, claim2, 2, { idempotency_key: "d2" })));
  assert.ok(dels.every((r) => r.status === 200 || r.status === 201));
  assert.equal(new Set(dels.map((r) => r.body.artifact.id)).size, 1);
  assert.equal(await count(db, "slice_artifacts"), 2);
  assert.equal(await count(db, "slice_events"), 6); // assigned, ack1, del1, rej1, ack2, del2
});

test("a race on review: one review, one event", async () => {
  const { db, env } = await world();
  const a = await assigned(env);
  const c1 = (await acked(env, a.id)).claim_id;
  const d1 = await delivered(env, a.id, c1, 1);

  const results = await Promise.all([0, 1, 2].map(() => reviewed(env, a.id, d1.body.artifact.id, "approved")));
  assert.ok(results.every((r) => r.status === 200), JSON.stringify(results.map((r) => [r.status, r.body.error])));
  assert.equal(new Set(results.map((r) => r.body.review.id)).size, 1);
  assert.equal(await count(db, "slice_reviews"), 1);
  assert.equal(await count(db, "slice_events"), 4);
});

/* ---------------------- 9. create replay is the whole intent -------------- */

test("reusing a task id is only a replay when the brief and the creator match too", async () => {
  const { db, env } = await world();
  await createIdentity(db, { id: "mgr2", name: "M2", role: "manager", provider: "local", token: "tm2", createdAt: NOW });
  const created = await assigned(env);

  // same fields, brief differs only by whitespace -> replay
  const sameBrief = await call(env, "POST", "/slice/assignments", {
    token: TM,
    body: { task_id: "task-1", title: "سكريبت ريل", brief: "  ٣٠ ثانية  ", owner_id: "ida-a", reviewer_id: "ida-b" },
  });
  assert.equal(sameBrief.status, 200);
  assert.equal(sameBrief.body.replayed, true);
  assert.equal(sameBrief.body.assignment.id, created.id);

  // a different brief is a different request
  const otherBrief = await call(env, "POST", "/slice/assignments", {
    token: TM,
    body: { task_id: "task-1", title: "سكريبت ريل", brief: "٦٠ ثانية", owner_id: "ida-a", reviewer_id: "ida-b" },
  });
  assert.equal(otherBrief.status, 409);
  assert.equal(otherBrief.body.error, "task_already_assigned");

  // so is a different creator
  const otherCreator = await call(env, "POST", "/slice/assignments", {
    token: "tm2",
    body: { task_id: "task-1", title: "سكريبت ريل", brief: "٣٠ ثانية", owner_id: "ida-a", reviewer_id: "ida-b" },
  });
  assert.equal(otherCreator.status, 409);
  assert.equal(otherCreator.body.error, "task_already_assigned");
});

/* ------------------------- 10. ACK contract ------------------------------- */

test("an ACK takes the expected attempt and a key, and replays atomically", async () => {
  const { db, env } = await world();
  const a = await assigned(env);

  const noAttempt = await call(env, "POST", `/slice/assignments/${a.id}/ack`, { token: TA, body: { idempotency_key: "k" } });
  assert.equal(noAttempt.status, 400);
  assert.equal(noAttempt.body.error, "attempt_required");

  const noKey = await call(env, "POST", `/slice/assignments/${a.id}/ack`, { token: TA, body: { attempt: 1 } });
  assert.equal(noKey.status, 400);
  assert.equal(noKey.body.error, "idempotency_key_required");

  const first = await ackCall(env, a.id, 1, "ack-a");
  assert.equal(first.status, 200);
  const again = await ackCall(env, a.id, 1, "ack-a");
  assert.equal(again.status, 200);
  assert.equal(again.body.replayed, true);
  assert.equal(again.body.claim_id, first.body.claim_id);
  assert.equal(await count(db, "slice_events"), 2);

  const otherKey = await ackCall(env, a.id, 1, "ack-b");
  assert.equal(otherKey.status, 409);
  assert.equal(otherKey.body.error, "already_acknowledged");
  assert.equal(otherKey.body.claim_id, first.body.claim_id);

  const wrongAttempt = await ackCall(env, a.id, 2, "ack-c");
  assert.equal(wrongAttempt.status, 409);
  assert.equal(wrongAttempt.body.error, "stale_attempt");
});

test("a late ACK from the first attempt cannot open a rework", async () => {
  const { db, env } = await world();
  const a = await assigned(env);
  const c1 = (await acked(env, a.id)).claim_id;
  const d1 = await delivered(env, a.id, c1, 1);
  await reviewed(env, a.id, d1.body.artifact.id, "rejected");

  const late = await ackCall(env, a.id, 1, "ack-late");
  assert.equal(late.status, 409);
  assert.equal(late.body.error, "stale_attempt");
  assert.equal(late.body.expected_attempt, 2);

  const after = await call(env, "GET", `/slice/assignments/${a.id}`, { token: TA });
  assert.equal(after.body.assignment.status, "rejected");
  assert.equal(after.body.assignment.claim_id, c1);
  assert.equal(await count(db, "slice_events"), 4);

  // only the rework ACK (attempt 2) opens it
  const rework = await ackCall(env, a.id, 2, "ack-r2");
  assert.equal(rework.status, 200);
  assert.equal(rework.body.attempt, 2);
  assert.notEqual(rework.body.claim_id, c1);
  assert.equal(await count(db, "slice_events"), 5);
});

/* ---------------------------- 11. inbox ----------------------------------- */

test("the inbox shows each identity its own assignments, with the next action", async () => {
  const { db, env } = await world();
  await createIdentity(db, { id: "ida-c", name: "C", role: "executor", provider: "nvidia", token: TC, createdAt: NOW });
  const a = await assigned(env);
  const other = await assigned(env, { task_id: "task-2", owner_id: "ida-c" });

  const ownerInbox = await call(env, "GET", "/slice/assignments", { token: TA });
  assert.equal(ownerInbox.status, 200);
  assert.equal(ownerInbox.body.count, 1);
  assert.equal(ownerInbox.body.assignments[0].id, a.id);
  assert.equal(ownerInbox.body.assignments[0].next_action, "ack");

  const managerInbox = await call(env, "GET", "/slice/assignments", { token: TM });
  assert.equal(managerInbox.body.count, 2);

  // the reviewer sees the assignment it reviews
  const reviewerInbox = await call(env, "GET", "/slice/assignments", { token: TB });
  assert.equal(reviewerInbox.body.count, 2);

  // and it moves on as the work moves on
  const c1 = (await acked(env, a.id)).claim_id;
  assert.equal((await call(env, "GET", "/slice/assignments", { token: TA })).body.assignments.find((x) => x.id === a.id).next_action, "deliver");
  const d1 = await delivered(env, a.id, c1, 1);
  assert.equal((await call(env, "GET", "/slice/assignments", { token: TB })).body.assignments.find((x) => x.id === a.id).next_action, "review");
  await reviewed(env, a.id, d1.body.artifact.id, "approved");
  assert.equal((await call(env, "GET", "/slice/assignments", { token: TA })).body.assignments.find((x) => x.id === a.id).next_action, "none");

  // filters and scope
  const filtered = await call(env, "GET", "/slice/assignments?status=approved", { token: TM });
  assert.equal(filtered.body.count, 1);
  assert.equal(filtered.body.assignments[0].id, a.id);

  const noRead = await call(env, "GET", "/slice/assignments", { token: "nope" });
  assert.equal(noRead.status, 401);
  assert.equal(other.owner_id, "ida-c");
});
