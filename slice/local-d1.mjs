// Minimal D1 stand-in backed by Node's built-in SQLite (same idea as
// test/d1-shim.mjs on dev/project-handoff). It implements only what the slice
// uses: env.DB.prepare(sql).bind(...).first() | .all() | .run() and .exec().
// Queries run against a real SQLite engine, so the SQL under test is the SQL
// that would ship — no stubbed results.

import { DatabaseSync } from "node:sqlite";

class Statement {
  constructor(db, sql) {
    this.db = db;
    this.sql = sql;
    this.args = [];
  }

  bind(...args) {
    this.args = args.map((a) => (a === undefined ? null : a));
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

  // D1 runs a batch as one transaction; so does this. A failing statement rolls
  // the whole batch back and the error propagates, exactly like D1.
  async batch(statements) {
    const out = [];
    this.db.exec("BEGIN");
    try {
      for (const st of statements) {
        const info = this.db.prepare(st.sql).run(...st.args);
        out.push({ success: true, meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) } });
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return out;
  }
}

export function makeD1(schemaSql = "") {
  return makeD1At(":memory:", schemaSql);
}

// Same stand-in, backed by a file: used by the local identity admin tool, which
// needs the identities to survive a restart.
export function makeD1File(path, schemaSql = "") {
  return makeD1At(path, schemaSql);
}

function makeD1At(path, schemaSql) {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys = ON");
  if (schemaSql) db.exec(schemaSql);
  return new D1(db);
}
