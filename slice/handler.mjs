// Veeky HQ — local isolated slice: request handler.
//
// Scope (closed, from the project manager's orders):
//   1. two independent work identities (A executor, B reviewer) + a manager identity
//      that records the assignment; every one of them has restricted access
//   2. a recorded owner assignment, created by the verified manager identity
//   3. A acknowledges (claim) and delivers an artifact, bound to that claim and attempt
//   4. B reviews the artifact of the current attempt, bound to that exact artifact
//   5. an event trail that shows every transition
//   6. idempotent claim/retry: a retry never runs the work twice
//
// Every mutation is one D1 batch (one transaction): state, result, event and the
// idempotency reservation land together or not at all.
//
// It is not mounted on the live router and there is no page for it. Local/mock
// D1 only. See slice/README.md.

import { authenticate, hasScope, hashToken, isManager, publicIdentity, uid } from "./identities.mjs";
import * as store from "./store.mjs";

const BASE = "/slice";
const VERDICTS = new Set(["approved", "rejected"]);
// One delivery plus two reworks: after the third rejected review the assignment is final.
const MAX_DELIVERIES = 3;
const MAX_TITLE = 200;
const MAX_TASK_ID = 200;
const MAX_BRIEF = 2000;
const MAX_CONTENT = 20000;

export async function handleSliceRequest(env, request, now = new Date().toISOString(), hooks = {}) {
  const requestId = uid("req");
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const path = url.pathname.replace(/\/+$/, "");
  try {
    if (!path.startsWith(BASE)) return json({ ok: false, error: "not_found" }, 404);
    const parts = path.slice(BASE.length).split("/").filter(Boolean);

    if (parts[0] === "identities" && parts.length === 1 && method === "GET") {
      return await listIdentities(env, request);
    }

    if (parts[0] !== "assignments") return json({ ok: false, error: "not_found" }, 404);

    if (parts.length === 1 && method === "POST") return await createAssignment(env, request, now, hooks);
    if (parts.length === 1 && method === "GET") return await inbox(env, request, url);
    if (parts.length === 2 && method === "GET") return await readAssignment(env, request, parts[1]);
    if (parts.length === 3 && method === "POST") {
      if (parts[2] === "ack") return await ack(env, request, parts[1], now, hooks);
      if (parts[2] === "deliver") return await deliver(env, request, parts[1], now, hooks);
      if (parts[2] === "review") return await review(env, request, parts[1], now, hooks);
    }
    return json({ ok: false, error: "not_found" }, 404);
  } catch (err) {
    // Internal details stay in the log; the caller gets a reference, never the SQL.
    console.error(`[slice] ${requestId} ${method} ${path}`, err && err.message ? err.message : err);
    return json({ ok: false, error: "internal_error", request_id: requestId }, 500);
  }
}

/* --------------------------------- create --------------------------------- */

async function createAssignment(env, request, now, hooks) {
  const identity = await authenticate(env.DB, request);
  if (!identity) return json({ ok: false, error: "unauthorized" }, 401);
  if (!isManager(identity) || !hasScope(identity, "assignment:create")) {
    return json({ ok: false, error: "manager_required" }, 403);
  }

  const body = (await request.json().catch(() => null)) || {};
  const taskId = str(body.task_id, MAX_TASK_ID);
  const title = str(body.title, MAX_TITLE);
  const ownerId = str(body.owner_id, 100);
  const reviewerId = str(body.reviewer_id, 100);
  const briefCheck = optionalText(body.brief, MAX_BRIEF);
  if (!taskId || !title || !ownerId || !reviewerId) {
    return json({ ok: false, error: "missing_fields", need: ["task_id", "title", "owner_id", "reviewer_id"] }, 400);
  }
  if (briefCheck.error) return json({ ok: false, error: "bad_field", field: "brief", max: MAX_BRIEF }, 400);
  if (body.task_id.length > MAX_TASK_ID || body.title.length > MAX_TITLE) {
    return json({ ok: false, error: "bad_field", field: "task_id/title", max: Math.max(MAX_TASK_ID, MAX_TITLE) }, 400);
  }
  if (ownerId === reviewerId) return json({ ok: false, error: "identities_must_differ" }, 400);

  const owner = await store.getIdentity(env.DB, ownerId);
  const reviewer = await store.getIdentity(env.DB, reviewerId);
  if (!owner || !owner.active) return json({ ok: false, error: "unknown_owner", owner_id: ownerId }, 400);
  if (!reviewer || !reviewer.active) return json({ ok: false, error: "unknown_reviewer", reviewer_id: reviewerId }, 400);
  if (owner.role !== "executor") return json({ ok: false, error: "owner_must_be_executor", owner_id: ownerId }, 400);
  if (reviewer.role !== "reviewer") return json({ ok: false, error: "reviewer_must_be_reviewer", reviewer_id: reviewerId }, 400);
  if (owner.provider === reviewer.provider) {
    // Veeky rule: the reviewer is always on a different provider than the executor.
    return json({ ok: false, error: "reviewer_provider_must_differ", provider: owner.provider }, 400);
  }
  if (!parseScopes(owner.scopes).includes("assignment:deliver") || !parseScopes(owner.scopes).includes("assignment:ack")) {
    return json({ ok: false, error: "owner_missing_scope" }, 400);
  }
  if (!parseScopes(reviewer.scopes).includes("assignment:review")) {
    return json({ ok: false, error: "reviewer_missing_scope" }, 400);
  }

  const intent = { ownerId, reviewerId, title, brief: briefCheck.value, createdBy: identity.id };
  const existing = await store.getAssignmentByTask(env.DB, taskId);
  if (existing) return replayCreate(existing, intent);

  const id = uid("asg");
  const statements = store.createStatements({
    assignment: { id, taskId, title, brief: briefCheck.value, ownerId, reviewerId, createdBy: identity.id, now },
    event: {
      assignmentId: id,
      actorId: identity.id,
      type: "assigned",
      detail: JSON.stringify({ task_id: taskId, owner_id: ownerId, reviewer_id: reviewerId }),
      now,
    },
  });

  const results = await runBatch(env.DB, statements, hooks);
  if (!changesOf(results, 0)) {
    // A concurrent create won the unique task_id: replay it or refuse it, never 500.
    const current = await store.getAssignmentByTask(env.DB, taskId);
    if (current) return replayCreate(current, intent);
    return json({ ok: false, error: "create_conflict" }, 409);
  }

  const created = await store.getAssignment(env.DB, id);
  return json({ ok: true, assignment: shapeAssignment(created) }, 201);
}

function replayCreate(existing, { ownerId, reviewerId, title, brief, createdBy }) {
  // The same task id is only a replay when the whole intent matches, including
  // the normalized brief and the creator. Anything else is a different request.
  const same =
    existing.owner_id === ownerId &&
    existing.reviewer_id === reviewerId &&
    existing.title === title &&
    normalizeBrief(existing.brief) === normalizeBrief(brief) &&
    existing.created_by === createdBy;
  if (!same) return json({ ok: false, error: "task_already_assigned", assignment_id: existing.id }, 409);
  return json({ ok: true, replayed: true, assignment: shapeAssignment(existing) }, 200);
}

function normalizeBrief(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

/* ----------------------------------- ack ---------------------------------- */

// The ACK is the claim. The first one claims an 'assigned' assignment; after a
// rejection the owner claims again with a NEW claim for a new attempt, so every
// delivery in the trail has its own claim and its own events.
async function ack(env, request, id, now, hooks) {
  const identity = await authenticate(env.DB, request);
  if (!identity) return json({ ok: false, error: "unauthorized" }, 401);
  if (!hasScope(identity, "assignment:ack")) return json({ ok: false, error: "missing_scope", scope: "assignment:ack" }, 403);

  const assignment = await store.getAssignment(env.DB, id);
  if (!assignment) return json({ ok: false, error: "assignment_not_found", assignment_id: id }, 404);
  if (assignment.owner_id !== identity.id) return json({ ok: false, error: "not_the_owner", owner_id: assignment.owner_id }, 403);

  const body = (await request.json().catch(() => null)) || {};
  const attempt = Number.isInteger(body.attempt) ? body.attempt : null;
  const callerKey = str(body.idempotency_key, 200);
  if (attempt === null || attempt < 1) return json({ ok: false, error: "attempt_required", need: "integer attempt number" }, 400);
  if (!callerKey) return json({ ok: false, error: "idempotency_key_required" }, 400);

  // A retry of an accepted ACK replays the original claim and writes no event,
  // even if the assignment has moved on since.
  const fp = await store.fingerprint({ attempt });
  const rowKey = store.idempotencyKey({ assignmentId: id, actorId: identity.id, operation: "ack", key: callerKey });
  const previous = await store.getIdempotency(env.DB, rowKey);
  if (previous) {
    if (previous.fingerprint !== fp) return json({ ok: false, error: "idempotency_conflict" }, 409);
    return json({ ...JSON.parse(previous.response), replayed: true }, 200);
  }

  if (attempt > MAX_DELIVERIES) {
    return json({ ok: false, error: "max_attempts_reached", max_deliveries: MAX_DELIVERIES }, 409);
  }
  if (assignment.deliveries !== attempt - 1) {
    return json({ ok: false, error: "stale_attempt", expected_attempt: assignment.deliveries + 1, got: attempt }, 409);
  }
  // attempt 1 claims an 'assigned' assignment; a rework claim only ever lands on
  // a 'rejected' one. A late ACK from an earlier attempt therefore cannot open a rework.
  const priorStatus = attempt === 1 ? "assigned" : "rejected";
  if (assignment.status !== priorStatus) {
    if (assignment.status === "acknowledged") {
      return json({ ok: false, error: "already_acknowledged", status: assignment.status, claim_id: assignment.claim_id }, 409);
    }
    if (assignment.status === "delivered") return json({ ok: false, error: "awaiting_review", status: assignment.status }, 409);
    if (assignment.status === "approved") return json({ ok: false, error: "already_approved", status: assignment.status }, 409);
    return json({ ok: false, error: "cannot_acknowledge", status: assignment.status, expected_status: priorStatus }, 409);
  }

  const claimId = uid("claim");
  const token = uid("tok");
  const response = { ok: true, claim_id: claimId, status: "acknowledged", attempt };
  const statements = store.ackStatements({
    id,
    claimId,
    priorStatus,
    priorDeliveries: attempt - 1,
    rowKey,
    actorId: identity.id,
    fp,
    response,
    token,
    event: {
      type: "acknowledged",
      detail: JSON.stringify({ claim_id: claimId, attempt }),
      now,
    },
  });

  const results = await runBatch(env.DB, statements, hooks);
  if (!changesOf(results, 0)) {
    const raced = await store.getIdempotency(env.DB, rowKey);
    if (raced) {
      if (raced.fingerprint !== fp) return json({ ok: false, error: "idempotency_conflict" }, 409);
      return json({ ...JSON.parse(raced.response), replayed: true }, 200);
    }
    const current = await store.getAssignment(env.DB, id);
    return json({ ok: false, error: "cannot_acknowledge", status: current ? current.status : "unknown" }, 409);
  }

  const current = await store.getAssignment(env.DB, id);
  return json({ ...response, assignment: shapeAssignment(current) }, 200);
}

/* --------------------------------- deliver -------------------------------- */

async function deliver(env, request, id, now, hooks) {
  const identity = await authenticate(env.DB, request);
  if (!identity) return json({ ok: false, error: "unauthorized" }, 401);
  if (!hasScope(identity, "assignment:deliver")) return json({ ok: false, error: "missing_scope", scope: "assignment:deliver" }, 403);

  const assignment = await store.getAssignment(env.DB, id);
  if (!assignment) return json({ ok: false, error: "assignment_not_found", assignment_id: id }, 404);
  if (assignment.owner_id !== identity.id) return json({ ok: false, error: "not_the_owner", owner_id: assignment.owner_id }, 403);

  const body = (await request.json().catch(() => null)) || {};
  const title = str(body.title, MAX_TITLE);
  const content = str(body.content, MAX_CONTENT);
  const callerKey = str(body.idempotency_key, 200);
  const claimId = str(body.claim_id, 100);
  const attempt = Number.isInteger(body.attempt) ? body.attempt : null;

  if (!title || !content) return json({ ok: false, error: "artifact_incomplete", need: ["title", "content"] }, 400);
  if (!callerKey) return json({ ok: false, error: "idempotency_key_required" }, 400);
  if (!claimId) return json({ ok: false, error: "claim_required" }, 400);
  if (attempt === null) return json({ ok: false, error: "attempt_required", need: "integer attempt number" }, 400);

  // A retry of an accepted delivery replays its original result, even if the
  // assignment has moved on since (rejected, reworked, approved).
  const fp = await store.fingerprint({ title, content, claim_id: claimId, attempt });
  const rowKey = store.idempotencyKey({ assignmentId: id, actorId: identity.id, operation: "deliver", key: callerKey });
  const previous = await store.getIdempotency(env.DB, rowKey);
  if (previous) {
    if (previous.fingerprint !== fp) return json({ ok: false, error: "idempotency_conflict" }, 409);
    return json({ ...JSON.parse(previous.response), replayed: true }, 200);
  }

  if (!assignment.claim_id) return json({ ok: false, error: "not_acknowledged", status: assignment.status }, 409);
  if (claimId !== assignment.claim_id) {
    // An old attempt's claim, or a claim that is not this assignment's.
    return json({ ok: false, error: "claim_mismatch", status: assignment.status }, 403);
  }
  if (attempt !== assignment.deliveries + 1) {
    return json({ ok: false, error: "stale_attempt", expected_attempt: assignment.deliveries + 1, got: attempt }, 409);
  }
  if (assignment.status === "rejected") {
    return json({ ok: false, error: "rework_not_claimed", status: assignment.status, hint: "acknowledge again for a new claim" }, 409);
  }
  if (assignment.status === "approved") return json({ ok: false, error: "already_approved", status: assignment.status }, 409);
  if (assignment.status === "assigned") return json({ ok: false, error: "not_acknowledged", status: assignment.status }, 409);

  const artifactId = await deterministicId("art", `${id}:${callerKey}`);
  const token = uid("tok");
  const response = {
    ok: true,
    status: "delivered",
    attempt,
    artifact: { id: artifactId, assignment_id: id, attempt, owner_id: identity.id, title, content, created_at: now },
  };
  const statements = store.deliveryStatements({
    id,
    claimId,
    attempt,
    artifactId,
    ownerId: identity.id,
    title,
    content,
    rowKey,
    actorId: identity.id,
    fp,
    response,
    token,
    now,
  });

  const results = await runBatch(env.DB, statements, hooks);
  if (!changesOf(results, 0)) {
    const raced = await store.getIdempotency(env.DB, rowKey);
    if (raced) {
      if (raced.fingerprint !== fp) return json({ ok: false, error: "idempotency_conflict" }, 409);
      return json({ ...JSON.parse(raced.response), replayed: true }, 200);
    }
    const current = await store.getAssignment(env.DB, id);
    if (current && (current.status === "delivered" || current.status === "approved" || current.status === "rejected")) {
      return json({ ok: false, error: "already_delivered", status: current.status, artifact_id: current.artifact_id }, 409);
    }
    return json({ ok: false, error: "not_acknowledged", status: current ? current.status : "unknown" }, 409);
  }

  const stored = await store.getArtifact(env.DB, artifactId);
  return json({ ...response, artifact: shapeArtifact(stored) }, 201);
}

/* --------------------------------- review --------------------------------- */

async function review(env, request, id, now, hooks) {
  const identity = await authenticate(env.DB, request);
  if (!identity) return json({ ok: false, error: "unauthorized" }, 401);
  if (!hasScope(identity, "assignment:review")) return json({ ok: false, error: "missing_scope", scope: "assignment:review" }, 403);

  const assignment = await store.getAssignment(env.DB, id);
  if (!assignment) return json({ ok: false, error: "assignment_not_found", assignment_id: id }, 404);
  if (assignment.reviewer_id !== identity.id) return json({ ok: false, error: "not_the_reviewer", reviewer_id: assignment.reviewer_id }, 403);

  const body = (await request.json().catch(() => null)) || {};
  const verdict = str(body.verdict, 20);
  const reason = str(body.reason, MAX_BRIEF);
  const callerKey = str(body.idempotency_key, 200);
  const artifactId = str(body.artifact_id, 100);
  const attempt = Number.isInteger(body.attempt) ? body.attempt : null;

  if (!VERDICTS.has(verdict)) return json({ ok: false, error: "bad_verdict", allowed: [...VERDICTS] }, 400);
  if (!callerKey) return json({ ok: false, error: "idempotency_key_required" }, 400);
  if (!artifactId) return json({ ok: false, error: "artifact_required", need: "artifact_id of the delivery being reviewed" }, 400);

  const fp = await store.fingerprint({ verdict, reason, artifact_id: artifactId, attempt });
  const rowKey = store.idempotencyKey({ assignmentId: id, actorId: identity.id, operation: "review", key: callerKey });
  const previous = await store.getIdempotency(env.DB, rowKey);
  if (previous) {
    if (previous.fingerprint !== fp) return json({ ok: false, error: "idempotency_conflict" }, 409);
    return json({ ...JSON.parse(previous.response), replayed: true }, 200);
  }

  if (assignment.status === "assigned" || assignment.status === "acknowledged") {
    return json({ ok: false, error: "nothing_to_review", status: assignment.status }, 409);
  }
  if (assignment.status !== "delivered") {
    return json({ ok: false, error: "not_reviewable", status: assignment.status }, 409);
  }
  if (artifactId !== assignment.artifact_id) {
    // A review must name the artifact of the current attempt.
    return json({ ok: false, error: "artifact_mismatch", current_artifact_id: assignment.artifact_id }, 409);
  }
  if (attempt !== null && attempt !== assignment.deliveries) {
    return json({ ok: false, error: "stale_attempt", expected_attempt: assignment.deliveries, got: attempt }, 409);
  }

  const reviewId = await deterministicId("rev", `${id}:${callerKey}`);
  const token = uid("tok");
  const response = {
    ok: true,
    status: verdict,
    final: verdict === "rejected" ? assignment.deliveries >= MAX_DELIVERIES : true,
    review: { id: reviewId, assignment_id: id, attempt: assignment.deliveries, artifact_id: artifactId, reviewer_id: identity.id, verdict, reason: reason || null, created_at: now },
  };
  const statements = store.reviewStatements({
    id,
    artifactId,
    attempt: assignment.deliveries,
    reviewId,
    reviewerId: identity.id,
    verdict,
    reason,
    rowKey,
    actorId: identity.id,
    fp,
    response,
    token,
    now,
  });

  const results = await runBatch(env.DB, statements, hooks);
  if (!changesOf(results, 0)) {
    const raced = await store.getIdempotency(env.DB, rowKey);
    if (raced) {
      if (raced.fingerprint !== fp) return json({ ok: false, error: "idempotency_conflict" }, 409);
      return json({ ...JSON.parse(raced.response), replayed: true }, 200);
    }
    const current = await store.getAssignment(env.DB, id);
    return json({ ok: false, error: "not_reviewable", status: current ? current.status : "unknown" }, 409);
  }

  const stored = await store.getReview(env.DB, reviewId);
  return json({ ...response, review: shapeReview(stored) }, 200);
}

/* --------------------------------- inbox ---------------------------------- */

// Discover assignments without knowing an id: an identity sees what is its own,
// the manager sees everything.
async function inbox(env, request, url) {
  const identity = await authenticate(env.DB, request);
  if (!identity) return json({ ok: false, error: "unauthorized" }, 401);
  if (!hasScope(identity, "assignment:read")) return json({ ok: false, error: "missing_scope", scope: "assignment:read" }, 403);

  const status = str(url.searchParams.get("status") || "", 30);
  const limitRaw = Number(url.searchParams.get("limit") || 50);
  const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 100) : 50;

  let sql = "SELECT * FROM slice_assignments";
  const args = [];
  const where = [];
  if (isManager(identity)) {
    // all
  } else if (identity.role === "reviewer") {
    where.push("reviewer_id=?");
    args.push(identity.id);
  } else {
    where.push("owner_id=?");
    args.push(identity.id);
  }
  if (status) {
    where.push("status=?");
    args.push(status);
  }
  if (where.length) sql += " WHERE " + where.join(" AND ");
  sql += " ORDER BY updated_at DESC, created_at DESC LIMIT ?";
  args.push(limit);

  const { results } = await env.DB.prepare(sql).bind(...args).all();
  const rows = results || [];
  const assignments = rows.map((row) => ({
    ...shapeAssignment(row),
    // what this identity can do next, so the CLI does not have to guess
    next_action: nextAction(row, identity),
  }));
  return json({ ok: true, count: assignments.length, identity: identity.id, assignments });
}

function nextAction(row, identity) {
  if (identity.role === "executor" && row.owner_id === identity.id) {
    if (row.status === "assigned") return "ack";
    if (row.status === "acknowledged") return "deliver";
    if (row.status === "rejected" && row.deliveries < MAX_DELIVERIES) return "ack";
  }
  if (identity.role === "reviewer" && row.reviewer_id === identity.id && row.status === "delivered") return "review";
  return "none";
}

/* ---------------------------------- read ---------------------------------- */

async function readAssignment(env, request, id) {
  const identity = await authenticate(env.DB, request);
  if (!identity) return json({ ok: false, error: "unauthorized" }, 401);
  if (!hasScope(identity, "assignment:read")) return json({ ok: false, error: "missing_scope", scope: "assignment:read" }, 403);

  const assignment = await store.getAssignment(env.DB, id);
  if (!assignment) return json({ ok: false, error: "assignment_not_found", assignment_id: id }, 404);
  const allowed = isManager(identity) || identity.id === assignment.owner_id || identity.id === assignment.reviewer_id;
  if (!allowed) return json({ ok: false, error: "not_your_assignment" }, 403);

  const artifact = assignment.artifact_id ? await store.getArtifact(env.DB, assignment.artifact_id) : null;
  const reviewRow = assignment.review_id ? await store.getReview(env.DB, assignment.review_id) : null;
  return json({
    ok: true,
    assignment: shapeAssignment(assignment),
    artifact: artifact ? shapeArtifact(artifact) : null,
    review: reviewRow ? shapeReview(reviewRow) : null,
    artifacts: (await store.listArtifacts(env.DB, id)).map(shapeArtifact),
    reviews: (await store.listReviews(env.DB, id)).map(shapeReview),
    events: await store.listEvents(env.DB, id),
  });
}

async function listIdentities(env, request) {
  const identity = await authenticate(env.DB, request);
  if (!identity) return json({ ok: false, error: "unauthorized" }, 401);
  if (!isManager(identity)) return json({ ok: false, error: "manager_required" }, 403);
  const rows = await store.listIdentities(env.DB);
  return json({ ok: true, count: rows.length, identities: rows.map(publicIdentity) });
}

/* --------------------------------- helpers -------------------------------- */

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function str(value, max) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) return "";
  return trimmed;
}

function optionalText(value, max) {
  if (value === undefined || value === null) return { value: null };
  if (typeof value !== "string" || value.length > max) return { error: true };
  const trimmed = value.trim();
  return { value: trimmed || null };
}

function parseScopes(raw) {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function deterministicId(prefix, seed) {
  return `${prefix}-${(await hashToken(seed)).slice(0, 16)}`;
}

// Test seam: the batch can be inspected or deliberately broken (fault injection)
// without changing the statements the slice ships.
async function runBatch(db, statements, hooks) {
  const final = typeof hooks.batch === "function" ? hooks.batch(statements) : statements;
  return store.runBatch(db, final);
}

function changesOf(results, index) {
  const row = Array.isArray(results) ? results[index] : null;
  return row && row.meta ? row.meta.changes : 0;
}

function shapeAssignment(row) {
  return {
    id: row.id,
    task_id: row.task_id,
    title: row.title,
    brief: row.brief,
    owner_id: row.owner_id,
    reviewer_id: row.reviewer_id,
    status: row.status,
    claim_id: row.claim_id,
    deliveries: row.deliveries,
    max_deliveries: MAX_DELIVERIES,
    attempts_left: Math.max(0, MAX_DELIVERIES - row.deliveries),
    final: isFinal(row),
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
    acked_at: row.acked_at,
    delivered_at: row.delivered_at,
    reviewed_at: row.reviewed_at,
    artifact_id: row.artifact_id,
    review_id: row.review_id,
  };
}

function isFinal(row) {
  if (!row) return false;
  if (row.status === "approved") return true;
  return row.status === "rejected" && row.deliveries >= MAX_DELIVERIES;
}

function shapeArtifact(row) {
  if (!row) return null;
  return {
    id: row.id,
    assignment_id: row.assignment_id,
    attempt: row.attempt,
    owner_id: row.owner_id,
    title: row.title,
    content: row.content,
    created_at: row.created_at,
  };
}

function shapeReview(row) {
  if (!row) return null;
  return {
    id: row.id,
    assignment_id: row.assignment_id,
    attempt: row.attempt,
    artifact_id: row.artifact_id,
    reviewer_id: row.reviewer_id,
    verdict: row.verdict,
    reason: row.reason,
    created_at: row.created_at,
  };
}

export { MAX_DELIVERIES };
