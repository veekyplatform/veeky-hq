-- Migration 0001 — the slice's tables.
-- Identical to slice/schema.sql, kept here as the migration the staging and
-- production databases would run. Apply it statement by statement: D1's exec()
-- cannot run a statement that spans more than one line.
-- Nothing in this repository applies it to any database.

-- Veeky HQ — local isolated slice: identities, assignment, ack/deliver/review.
-- Mock/local D1 only. Nothing here is applied to the production database.
--
-- The slice adds its own tables and never touches the live tables (agents, tasks,
-- artifacts, events, ...). A task_id here is a plain string, not a foreign key, so
-- the slice can be mounted later without a migration of existing rows.

CREATE TABLE IF NOT EXISTS slice_identities (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  role        TEXT NOT NULL,              -- 'executor' | 'reviewer' | 'manager'
  provider    TEXT NOT NULL,              -- one provider per identity (Veeky rule)
  token_hash  TEXT NOT NULL UNIQUE,       -- sha256 of the bearer token, never the token
  scopes      TEXT NOT NULL,              -- JSON array, e.g. ["assignment:ack"]
  active      INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS slice_assignments (
  id            TEXT PRIMARY KEY,
  task_id       TEXT NOT NULL UNIQUE,     -- one assignment per task: a retried create cannot duplicate it
  title         TEXT NOT NULL,
  brief         TEXT,
  owner_id      TEXT NOT NULL,            -- identity A: acknowledges and delivers
  reviewer_id   TEXT NOT NULL,            -- identity B: reviews the artifact
  status        TEXT NOT NULL DEFAULT 'assigned',
                -- assigned -> acknowledged -> delivered -> approved
--          rejected -> acknowledged (new claim, new attempt) -> delivered -> ... (max 3 deliveries)
  claim_id      TEXT,                     -- the current claim; replaced by every new ACK
  deliveries    INTEGER NOT NULL DEFAULT 0, -- completed deliveries (max 3: one + two reworks)
  artifact_id   TEXT,                     -- latest artifact
  review_id     TEXT,
  created_by    TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  acked_at      TEXT,
  delivered_at  TEXT,
  reviewed_at   TEXT
);

CREATE TABLE IF NOT EXISTS slice_artifacts (
  id             TEXT PRIMARY KEY,        -- deterministic from (assignment, idempotency key)
  assignment_id  TEXT NOT NULL,
  attempt        INTEGER NOT NULL DEFAULT 1, -- 1, 2 or 3: which delivery of this assignment
  owner_id       TEXT NOT NULL,
  title          TEXT NOT NULL,
  content        TEXT NOT NULL,
  created_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS slice_reviews (
  id             TEXT PRIMARY KEY,        -- deterministic from (assignment, idempotency key)
  assignment_id  TEXT NOT NULL,
  attempt        INTEGER NOT NULL DEFAULT 1, -- the delivery this review belongs to
  artifact_id    TEXT NOT NULL,
  reviewer_id    TEXT NOT NULL,
  verdict        TEXT NOT NULL,           -- 'approved' | 'rejected'
  reason         TEXT,
  created_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS slice_events (
  seq            INTEGER PRIMARY KEY AUTOINCREMENT,
  assignment_id  TEXT NOT NULL,
  actor_id       TEXT,
  type           TEXT NOT NULL,           -- assigned | acknowledged | delivered | review_approved | review_rejected
  from_status    TEXT,
  to_status      TEXT,
  detail         TEXT,
  created_at     TEXT NOT NULL
);

-- One row per (assignment, actor, operation, caller key). A retry with the same key
-- returns the stored response and never runs the work again; the same key with a
-- different payload is refused instead of silently overwriting.
CREATE TABLE IF NOT EXISTS slice_idempotency (
  key            TEXT PRIMARY KEY,        -- assignment:actor:operation:caller-key
  assignment_id  TEXT NOT NULL,
  actor_id       TEXT NOT NULL,
  operation      TEXT NOT NULL,
  fingerprint    TEXT NOT NULL,
  response       TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  token          TEXT NOT NULL DEFAULT '' -- marks the one request whose batch reserved this row
);

CREATE INDEX IF NOT EXISTS idx_slice_events_assignment ON slice_events(assignment_id, seq);
CREATE INDEX IF NOT EXISTS idx_slice_assignments_owner ON slice_assignments(owner_id, status);
CREATE INDEX IF NOT EXISTS idx_slice_assignments_reviewer ON slice_assignments(reviewer_id, status);
