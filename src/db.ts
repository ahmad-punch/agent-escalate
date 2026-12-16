import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type Db = DatabaseSync;

/** Each entry upgrades the schema by one version. Append; never edit a released entry. */
const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    project TEXT NOT NULL,
    parent_id TEXT,
    branch TEXT,
    transcript_path TEXT NOT NULL UNIQUE,
    bytes_read INTEGER NOT NULL DEFAULT 0,
    started_at TEXT NOT NULL,
    last_at TEXT NOT NULL
  );
  CREATE INDEX sessions_by_project ON sessions (project, last_at);

  CREATE TABLE messages (
    id INTEGER PRIMARY KEY,
    uid TEXT NOT NULL UNIQUE,
    session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    kind TEXT NOT NULL CHECK (kind IN ('prompt', 'text', 'tool_use', 'tool_result')),
    text TEXT NOT NULL,
    at TEXT NOT NULL
  );
  CREATE INDEX messages_by_session ON messages (session_id, id);

  CREATE VIRTUAL TABLE messages_fts USING fts5 (text, content = 'messages', content_rowid = 'id');
  CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts (rowid, text) VALUES (new.id, new.text);
  END;
  CREATE TRIGGER messages_fts_delete AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts (messages_fts, rowid, text) VALUES ('delete', old.id, old.text);
  END;

  CREATE TABLE instructions (
    id INTEGER PRIMARY KEY,
    project TEXT,
    text TEXT NOT NULL,
    created_at TEXT NOT NULL,
    retired_at TEXT
  );

  CREATE TABLE loop_runs (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    project TEXT NOT NULL,
    -- The checkout the agent runs in, which is not the project when that is a worktree.
    directory TEXT NOT NULL,
    config_path TEXT NOT NULL,
    session_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('running', 'waiting', 'done', 'stopped', 'failed')),
    iteration INTEGER NOT NULL DEFAULT 0,
    started_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    stop_reason TEXT
  );

  CREATE TABLE escalations (
    id INTEGER PRIMARY KEY,
    project TEXT NOT NULL,
    session_id TEXT,
    loop_run_id INTEGER REFERENCES loop_runs (id),
    kind TEXT NOT NULL CHECK (kind IN ('question', 'approval')),
    question TEXT NOT NULL,
    options TEXT NOT NULL DEFAULT '[]',
    recommended TEXT,
    risk TEXT NOT NULL CHECK (risk IN ('low', 'medium', 'high')),
    context TEXT,
    action_tool TEXT,
    action_hash TEXT,
    action_preview TEXT,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'cancelled')),
    answer TEXT,
    note TEXT,
    created_at TEXT NOT NULL,
    answered_at TEXT,
    used_at TEXT
  );
  CREATE INDEX escalations_by_status ON escalations (status, project);
  -- The same blocked call retried in a loop must not file a second request.
  CREATE UNIQUE INDEX one_open_approval_per_action ON escalations (project, action_hash)
    WHERE kind = 'approval' AND status = 'open';

  CREATE TABLE decisions (
    id INTEGER PRIMARY KEY,
    project TEXT NOT NULL,
    question TEXT NOT NULL,
    question_key TEXT NOT NULL,
    answer TEXT NOT NULL,
    note TEXT,
    risk TEXT NOT NULL,
    escalation_id INTEGER REFERENCES escalations (id),
    created_at TEXT NOT NULL,
    retired_at TEXT
  );
  CREATE UNIQUE INDEX one_live_decision_per_question ON decisions (project, question_key)
    WHERE retired_at IS NULL;
  `,
];

export function defaultDbPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.AGENT_ESCALATE_DB) return env.AGENT_ESCALATE_DB;
  const base = env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  return join(base, "agent-escalate", "agent-escalate.db");
}

/** Opens the database, creating it readable by the current user only. */
export function openDb(path: string = defaultDbPath()): Db {
  const inMemory = path === ":memory:";
  if (!inMemory) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const isNew = !inMemory && !existsSync(path);
  const db = new DatabaseSync(path);
  if (isNew) chmodSync(path, 0o600);
  // Hooks, the MCP server and a loop all write at once, so wait for locks.
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  migrate(db);
  return db;
}

function schemaVersion(db: Db): number {
  return (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
}

function migrate(db: Db): void {
  if (schemaVersion(db) > MIGRATIONS.length) {
    throw new Error(
      "This database was written by a newer agent-escalate. Upgrade the CLI, or point AGENT_ESCALATE_DB at another file.",
    );
  }
  if (schemaVersion(db) === MIGRATIONS.length) return;
  transaction(db, () => {
    // Re-read inside the lock: another process may have migrated while this one waited.
    for (let version = schemaVersion(db); version < MIGRATIONS.length; version++) {
      db.exec(MIGRATIONS[version] as string);
      db.exec(`PRAGMA user_version = ${version + 1}`);
    }
  });
}

/** Runs `work` in a write transaction, rolling back if it throws. Not re-entrant. */
export function transaction<T>(db: Db, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
