-- Veeky HQ schema, dumped from the live D1 2026-12-13
CREATE TABLE agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  name_en TEXT,
  role TEXT,
  team TEXT,
  desk INTEGER,
  color TEXT,
  persona TEXT,
  created_at TEXT DEFAULT (datetime('now'))
, provider TEXT, model TEXT, role_type TEXT DEFAULT 'executor', active INTEGER DEFAULT 1, memory TEXT, deleted INTEGER DEFAULT 0);
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  brief TEXT,
  assignee TEXT,
  team TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  priority INTEGER DEFAULT 2,
  source TEXT DEFAULT 'manual',
  parent_id TEXT,
  error TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  started_at TEXT,
  finished_at TEXT
, project_id TEXT, expected TEXT, review_status TEXT, review_reason TEXT, attempts INTEGER DEFAULT 0);
CREATE TABLE artifacts (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  agent_id TEXT,
  kind TEXT DEFAULT 'text',
  title TEXT,
  content TEXT,
  model TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  role TEXT NOT NULL,
  agent_id TEXT,
  content TEXT,
  model TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT,
  task_id TEXT,
  type TEXT,
  text TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT
);
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  created_at TEXT,
  expires_at TEXT
);
CREATE TABLE usage (
  day TEXT,
  provider TEXT,
  model TEXT,
  calls INTEGER DEFAULT 0,
  PRIMARY KEY (day, provider, model)
);
CREATE TABLE projects (
  id TEXT PRIMARY KEY, title TEXT, brief TEXT, mode TEXT DEFAULT 'split',
  status TEXT DEFAULT 'planned', created_at TEXT DEFAULT (datetime('now')), updated_at TEXT
);
CREATE TABLE reviews (
  id TEXT PRIMARY KEY, task_id TEXT, reviewer_id TEXT, provider TEXT, model TEXT,
  verdict TEXT, reason TEXT, attempt INTEGER, created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE providers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT,
  status TEXT NOT NULL,
  note TEXT,
  agent_id TEXT,
  updated_at TEXT NOT NULL
, capability TEXT);
CREATE TABLE room_messages (
      id TEXT PRIMARY KEY,
      author_id TEXT,
      author_name TEXT,
      author_color TEXT,
      provider TEXT,
      role TEXT DEFAULT 'employee',
      body TEXT NOT NULL,
      parent_id TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
CREATE INDEX idx_tasks_status ON tasks(status);
CREATE INDEX idx_artifacts_task ON artifacts(task_id);
CREATE INDEX idx_events_created ON events(created_at);
