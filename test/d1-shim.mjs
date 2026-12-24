// Minimal D1 stand-in for tests, backed by Node's built-in SQLite.
// It implements only what the Veeky HQ API actually uses:
//   env.DB.prepare(sql).bind(...args).first() | .all() | .run()
// Queries run against a real SQLite engine, so the SQL under test is the SQL
// that ships — no stubbing of results.

import { DatabaseSync } from "node:sqlite";

class Statement {
  constructor(db, sql) {
    this.db = db;
    this.sql = sql;
    this.args = [];
  }

  bind(...args) {
    this.args = args;
    return this;
  }

  async first() {
    const row = this.db.prepare(this.sql).get(...this.args);
    return row === undefined ? null : row;
  }

  async all() {
    const results = this.db.prepare(this.sql).all(...this.args);
    return { success: true, results };
  }

  async run() {
    const info = this.db.prepare(this.sql).run(...this.args);
    return { success: true, meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) } };
  }
}

class D1 {
  constructor(db) {
    this.db = db;
  }

  prepare(sql) {
    return new Statement(this.db, sql);
  }

  async exec(sql) {
    this.db.exec(sql);
    return { count: 0, duration: 0 };
  }
}

export function makeD1(schemaSql = "") {
  const db = new DatabaseSync(":memory:");
  if (schemaSql) db.exec(schemaSql);
  return new D1(db);
}

export const SCHEMA = `
CREATE TABLE agents (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, name_en TEXT, role TEXT, team TEXT, desk INTEGER,
  color TEXT, persona TEXT, created_at TEXT DEFAULT (datetime('now')),
  provider TEXT, model TEXT, role_type TEXT DEFAULT 'executor', active INTEGER DEFAULT 1,
  memory TEXT, deleted INTEGER DEFAULT 0
);
CREATE TABLE tasks (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, brief TEXT, assignee TEXT, team TEXT,
  status TEXT NOT NULL DEFAULT 'queued', priority INTEGER DEFAULT 2, source TEXT DEFAULT 'manual',
  parent_id TEXT, error TEXT, created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')), started_at TEXT, finished_at TEXT,
  project_id TEXT, expected TEXT, review_status TEXT, review_reason TEXT, attempts INTEGER DEFAULT 0
);
CREATE TABLE artifacts (
  id TEXT PRIMARY KEY, task_id TEXT, agent_id TEXT, kind TEXT DEFAULT 'text', title TEXT,
  content TEXT, model TEXT, created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE reviews (
  id TEXT PRIMARY KEY, task_id TEXT, reviewer_id TEXT, provider TEXT, model TEXT,
  verdict TEXT, reason TEXT, attempt INTEGER, created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE projects (
  id TEXT PRIMARY KEY, title TEXT, brief TEXT, mode TEXT DEFAULT 'split',
  status TEXT DEFAULT 'planned', created_at TEXT DEFAULT (datetime('now')), updated_at TEXT
);
CREATE TABLE deliverables (
  id TEXT PRIMARY KEY, project_id TEXT, title TEXT, content TEXT, model TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT, task_id TEXT, type TEXT, text TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY, created_at TEXT, expires_at TEXT
);
`;
