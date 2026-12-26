// D1 access for the local isolated slice.
//
// Every mutation is ONE batch of statements, and D1 runs a batch as a single
// transaction: the state change, the result row, the event and the idempotency
// reservation either all land or none of them do. Each statement after the
// state change is guarded, so a request that lost a race writes nothing at all
// (no event, no artifact, no idempotency row).
//
// Guard chain for a delivery, for example:
//   1. UPDATE ... WHERE status='acknowledged' AND claim_id=? AND deliveries=?   -> wins or not
//   2. INSERT OR IGNORE idempotency ... WHERE EXISTS(artifact_id set by 1)      -> reserve this attempt
//   3. INSERT OR IGNORE artifact  ... WHERE EXISTS(idempotency row with my token)
//   4. INSERT event               ... WHERE EXISTS(idempotency row with my token)

import { hashToken } from "./identities.mjs";

/* ---------------------------------- reads --------------------------------- */

export async function getAssignment(db, id) {
  return db.prepare("SELECT * FROM slice_assignments WHERE id=?").bind(id).first();
}

export async function getAssignmentByTask(db, taskId) {
  return db.prepare("SELECT * FROM slice_assignments WHERE task_id=?").bind(taskId).first();
}

export async function getIdentity(db, id) {
  return db.prepare("SELECT * FROM slice_identities WHERE id=?").bind(id).first();
}

export async function getArtifact(db, id) {
  return db.prepare("SELECT * FROM slice_artifacts WHERE id=?").bind(id).first();
}

export async function getReview(db, id) {
  return db.prepare("SELECT * FROM slice_reviews WHERE id=?").bind(id).first();
}

export async function listArtifacts(db, assignmentId) {
  const { results } = await db
    .prepare("SELECT * FROM slice_artifacts WHERE assignment_id=? ORDER BY attempt, created_at")
    .bind(assignmentId)
    .all();
  return results || [];
}

export async function listReviews(db, assignmentId) {
  const { results } = await db
    .prepare("SELECT * FROM slice_reviews WHERE assignment_id=? ORDER BY attempt, created_at")
    .bind(assignmentId)
    .all();
  return results || [];
}

export async function listEvents(db, assignmentId) {
  const { results } = await db
    .prepare("SELECT seq,actor_id,type,from_status,to_status,detail,created_at FROM slice_events WHERE assignment_id=? ORDER BY seq")
    .bind(assignmentId)
    .all();
  return (results || []).map((row) => ({
    seq: row.seq,
    actor_id: row.actor_id,
    type: row.type,
    from_status: row.from_status,
    to_status: row.to_status,
    detail: parseJson(row.detail),
    created_at: row.created_at,
  }));
}

export async function listIdentities(db) {
  const { results } = await db.prepare("SELECT * FROM slice_identities ORDER BY created_at, id").all();
  return results || [];
}

function parseJson(raw) {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/* ------------------------------- idempotency ------------------------------ */

export function idempotencyKey({ assignmentId, actorId, operation, key }) {
  return `${assignmentId}:${actorId}:${operation}:${key}`;
}

export async function getIdempotency(db, rowKey) {
  return db.prepare("SELECT * FROM slice_idempotency WHERE key=?").bind(rowKey).first();
}

export async function fingerprint(value) {
  return hashToken(JSON.stringify(value));
}

/* --------------------------------- batches -------------------------------- */

const IDEMPOTENCY_INSERT = `INSERT OR IGNORE INTO slice_idempotency
  (key,assignment_id,actor_id,operation,fingerprint,response,created_at,token)
  SELECT ?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM slice_assignments WHERE id=? AND %GUARD% AND status=?)`;

const EVENT_INSERT = `INSERT INTO slice_events (assignment_id,actor_id,type,from_status,to_status,detail,created_at)
  SELECT ?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM slice_idempotency WHERE key=? AND token=?)`;

const ARTIFACT_INSERT = `INSERT OR IGNORE INTO slice_artifacts (id,assignment_id,attempt,owner_id,title,content,created_at)
  SELECT ?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM slice_idempotency WHERE key=? AND token=?)`;

const REVIEW_INSERT = `INSERT OR IGNORE INTO slice_reviews (id,assignment_id,attempt,artifact_id,reviewer_id,verdict,reason,created_at)
  SELECT ?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM slice_idempotency WHERE key=? AND token=?)`;

export function createStatements({ assignment, event }) {
  return [
    {
      sql: `INSERT OR IGNORE INTO slice_assignments
        (id,task_id,title,brief,owner_id,reviewer_id,status,created_by,created_at,updated_at,deliveries)
        VALUES (?,?,?,?,?,?,'assigned',?,?,?,0)`,
      args: [
        assignment.id,
        assignment.taskId,
        assignment.title,
        assignment.brief,
        assignment.ownerId,
        assignment.reviewerId,
        assignment.createdBy,
        assignment.now,
        assignment.now,
      ],
    },
    {
      // only the request that actually inserted the row writes the event
      sql: `INSERT INTO slice_events (assignment_id,actor_id,type,from_status,to_status,detail,created_at)
        SELECT ?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM slice_assignments WHERE id=? AND created_by=?)`,
      args: [event.assignmentId, event.actorId, event.type, null, "assigned", event.detail, event.now, event.assignmentId, event.actorId],
    },
  ];
}

export function ackStatements({ id, claimId, priorStatus, priorDeliveries, rowKey, actorId, fp, response, token, event }) {
  return [
    {
      // the claim only lands on the exact state the caller expected: a late ACK
      // from an earlier attempt cannot claim, and so cannot open a rework
      sql: `UPDATE slice_assignments SET status='acknowledged', claim_id=?, acked_at=?, updated_at=?
        WHERE id=? AND status=? AND deliveries=?`,
      args: [claimId, event.now, event.now, id, priorStatus, priorDeliveries],
    },
    {
      sql: IDEMPOTENCY_INSERT.replace("%GUARD%", "claim_id=?"),
      args: [rowKey, id, actorId, "ack", fp, JSON.stringify(response), event.now, token, id, claimId, "acknowledged"],
    },
    {
      sql: `INSERT INTO slice_events (assignment_id,actor_id,type,from_status,to_status,detail,created_at)
        SELECT ?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM slice_idempotency WHERE key=? AND token=?)`,
      args: [id, actorId, event.type, priorStatus, "acknowledged", event.detail, event.now, rowKey, token],
    },
  ];
}

export function deliveryStatements({ id, claimId, attempt, artifactId, ownerId, title, content, rowKey, actorId, fp, response, token, now }) {
  return [
    {
      sql: `UPDATE slice_assignments SET status='delivered', artifact_id=?, delivered_at=?, updated_at=?, deliveries=deliveries+1
        WHERE id=? AND status='acknowledged' AND claim_id=? AND deliveries=?`,
      args: [artifactId, now, now, id, claimId, attempt - 1],
    },
    {
      sql: IDEMPOTENCY_INSERT.replace("%GUARD%", "artifact_id=?"),
      args: [rowKey, id, actorId, "deliver", fp, JSON.stringify(response), now, token, id, artifactId, "delivered"],
    },
    {
      sql: ARTIFACT_INSERT,
      args: [artifactId, id, attempt, ownerId, title, content, now, rowKey, token],
    },
    {
      sql: EVENT_INSERT,
      args: [id, actorId, "delivered", "acknowledged", "delivered", JSON.stringify({ artifact_id: artifactId, title, attempt }), now, rowKey, token],
    },
  ];
}

export function reviewStatements({ id, artifactId, attempt, reviewId, reviewerId, verdict, reason, rowKey, actorId, fp, response, token, now }) {
  return [
    {
      sql: `UPDATE slice_assignments SET status=?, review_id=?, reviewed_at=?, updated_at=?
        WHERE id=? AND status='delivered' AND artifact_id=?`,
      args: [verdict, reviewId, now, now, id, artifactId],
    },
    {
      sql: IDEMPOTENCY_INSERT.replace("%GUARD%", "review_id=?"),
      args: [rowKey, id, actorId, "review", fp, JSON.stringify(response), now, token, id, reviewId, verdict],
    },
    {
      sql: REVIEW_INSERT,
      args: [reviewId, id, attempt, artifactId, reviewerId, verdict, reason, now, rowKey, token],
    },
    {
      sql: EVENT_INSERT,
      args: [
        id,
        actorId,
        `review_${verdict}`,
        "delivered",
        verdict,
        JSON.stringify({ review_id: reviewId, artifact_id: artifactId, reason: reason || null, attempt }),
        now,
        rowKey,
        token,
      ],
    },
  ];
}

// One round trip, one transaction. A throw from the database rolls the whole
// batch back, so a failed step can never leave half a write behind.
export async function runBatch(db, statements) {
  return db.batch(statements.map((s) => db.prepare(s.sql).bind(...s.args)));
}
