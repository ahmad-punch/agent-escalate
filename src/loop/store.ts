import type { Db } from "../db.js";
import type { LoopRun, LoopStatus } from "../types.js";

interface LoopRow {
  id: number;
  name: string;
  project: string;
  directory: string;
  config_path: string;
  session_id: string | null;
  status: LoopStatus;
  iteration: number;
  started_at: string;
  updated_at: string;
  stop_reason: string | null;
}

function toRun(row: LoopRow): LoopRun {
  return {
    id: row.id,
    name: row.name,
    project: row.project,
    directory: row.directory,
    configPath: row.config_path,
    sessionId: row.session_id,
    status: row.status,
    iteration: row.iteration,
    startedAt: row.started_at,
    updatedAt: row.updated_at,
    stopReason: row.stop_reason,
  };
}

export function createRun(
  db: Db,
  input: { name: string; project: string; directory: string; configPath: string },
  now: Date,
): LoopRun {
  const { lastInsertRowid } = db
    .prepare(
      `INSERT INTO loop_runs (name, project, directory, config_path, status, started_at, updated_at)
       VALUES (?, ?, ?, ?, 'running', ?, ?)`,
    )
    .run(
      input.name,
      input.project,
      input.directory,
      input.configPath,
      now.toISOString(),
      now.toISOString(),
    );
  return getRun(db, Number(lastInsertRowid)) as LoopRun;
}

export function getRun(db: Db, id: number): LoopRun | null {
  const row = db.prepare("SELECT * FROM loop_runs WHERE id = ?").get(id);
  return row ? toRun(row as unknown as LoopRow) : null;
}

export function listRuns(db: Db, project?: string): LoopRun[] {
  const rows = db
    .prepare("SELECT * FROM loop_runs WHERE (:project IS NULL OR project = :project) ORDER BY id")
    .all({ project: project ?? null });
  return (rows as unknown as LoopRow[]).map(toRun);
}

export interface RunChanges {
  status?: LoopStatus;
  iteration?: number;
  sessionId?: string;
  /** Pass null to clear. */
  stopReason?: string | null;
  /**
   * `updated_at` marks the last moment the agent was brought up to date, so answers made
   * after it are the ones still to deliver. Only touch it when that is what happened.
   */
  touch?: Date;
}

export function updateRun(db: Db, id: number, changes: RunChanges): void {
  db.prepare(
    `UPDATE loop_runs SET
       status = COALESCE(:status, status),
       iteration = COALESCE(:iteration, iteration),
       session_id = COALESCE(:session, session_id),
       stop_reason = CASE WHEN :set_reason THEN :reason ELSE stop_reason END,
       updated_at = COALESCE(:touch, updated_at)
     WHERE id = :id`,
  ).run({
    id,
    status: changes.status ?? null,
    iteration: changes.iteration ?? null,
    session: changes.sessionId ?? null,
    set_reason: changes.stopReason === undefined ? 0 : 1,
    reason: changes.stopReason ?? null,
    touch: changes.touch?.toISOString() ?? null,
  });
}

/** Ends a run that a person or a signal has not already ended. */
export function finishRun(db: Db, id: number, status: LoopStatus, reason: string): void {
  db.prepare(
    `UPDATE loop_runs SET status = :status, stop_reason = :reason
     WHERE id = :id AND status IN ('running', 'waiting')`,
  ).run({ id, status, reason });
}
