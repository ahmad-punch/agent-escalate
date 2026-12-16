import { type Db, transaction } from "./db.js";
import type { Decision, Escalation, Risk } from "./types.js";

/** An approval nobody spends within this time lapses, so it cannot be used by surprise later. */
export const APPROVAL_LIFETIME_MS = 24 * 60 * 60 * 1000;

interface Origin {
  project: string;
  sessionId: string | null;
  loopRunId: number | null;
}

export interface QuestionInput extends Origin {
  question: string;
  options: string[];
  recommended: string | null;
  risk: Risk;
  context: string | null;
}

export type QuestionResult =
  | { status: "decided"; decision: Decision }
  | { status: "waiting"; escalation: Escalation; isNew: boolean };

/**
 * Files a question, unless a person already answered the same one in this project.
 * High-risk questions are always asked again.
 */
export function askQuestion(db: Db, input: QuestionInput, now: Date): QuestionResult {
  return transaction(db, () => {
    const key = questionKey(input.question);
    const decision = liveDecision(db, input.project, key);
    if (decision && decision.risk !== "high" && input.risk !== "high") {
      return { status: "decided", decision };
    }
    const open = listEscalations(db, { project: input.project, status: "open" }).find(
      (item) =>
        item.kind === "question" &&
        item.loopRunId === input.loopRunId &&
        questionKey(item.question) === key,
    );
    if (open) return { status: "waiting", escalation: open, isNew: false };
    const { lastInsertRowid } = db
      .prepare(
        `INSERT INTO escalations
           (project, session_id, loop_run_id, kind, question, options, recommended, risk, context, created_at)
         VALUES (?, ?, ?, 'question', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.project,
        input.sessionId,
        input.loopRunId,
        input.question,
        JSON.stringify(input.options),
        input.recommended,
        input.risk,
        input.context,
        now.toISOString(),
      );
    return { status: "waiting", escalation: mustGet(db, Number(lastInsertRowid)), isNew: true };
  });
}

export interface ActionInput extends Origin {
  tool: string;
  /** Identifies the exact call, including the directory it runs in. */
  hash: string;
  preview: string;
  reason: string;
  risk: Risk;
}

export interface ActionVerdict {
  verdict: "allow" | "deny" | "wait";
  escalation: Escalation;
  isNew: boolean;
}

/**
 * Decides whether a guarded tool call may run now. An approval covers one exact call,
 * once. A refusal holds for the rest of the session or loop run that received it.
 */
export function requestAction(db: Db, input: ActionInput, now: Date): ActionVerdict {
  return transaction(db, () => {
    const history = (
      db
        .prepare(
          `SELECT * FROM escalations
           WHERE kind = 'approval' AND project = ? AND action_hash = ? ORDER BY id DESC`,
        )
        .all(input.project, input.hash) as unknown as EscalationRow[]
    ).map(toEscalation);

    const open = history.find((item) => item.status === "open");
    if (open) return { verdict: "wait", escalation: open, isNew: false };

    const refused = history.find(
      (item) => item.status === "answered" && item.answer === "deny" && sameOrigin(item, input),
    );
    const approved = history.find(
      (item) =>
        item.status === "answered" &&
        item.answer === "approve" &&
        item.usedAt === null &&
        now.getTime() - Date.parse(item.answeredAt as string) < APPROVAL_LIFETIME_MS,
    );
    // The latest answer wins when a person changed their mind.
    if (approved && (!refused || approved.id > refused.id)) {
      db.prepare("UPDATE escalations SET used_at = ? WHERE id = ?").run(
        now.toISOString(),
        approved.id,
      );
      return { verdict: "allow", escalation: mustGet(db, approved.id), isNew: false };
    }
    if (refused) return { verdict: "deny", escalation: refused, isNew: false };

    const { lastInsertRowid } = db
      .prepare(
        `INSERT INTO escalations
           (project, session_id, loop_run_id, kind, question, options, risk, context,
            action_tool, action_hash, action_preview, created_at)
         VALUES (?, ?, ?, 'approval', ?, '["approve","deny"]', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.project,
        input.sessionId,
        input.loopRunId,
        `Allow ${input.tool}?`,
        input.risk,
        input.reason,
        input.tool,
        input.hash,
        input.preview,
        now.toISOString(),
      );
    return { verdict: "wait", escalation: mustGet(db, Number(lastInsertRowid)), isNew: true };
  });
}

function sameOrigin(item: Escalation, origin: Origin): boolean {
  return (
    (item.loopRunId !== null && item.loopRunId === origin.loopRunId) ||
    (item.sessionId !== null && item.sessionId === origin.sessionId)
  );
}

export interface AnswerInput {
  answer: string;
  note: string | null;
  /** Questions only: reuse this answer when the same question comes up again. */
  remember: boolean;
}

/** Records a person's answer. Callers must have checked that a person is answering. */
export function answerEscalation(db: Db, id: number, input: AnswerInput, now: Date): Escalation {
  return transaction(db, () => {
    const item = getEscalation(db, id);
    if (!item) throw new Error(`There is no request #${id}. Run \`agent-escalate inbox\`.`);
    if (item.status !== "open") throw new Error(`Request #${id} is already ${item.status}.`);
    if (input.answer.trim() === "") throw new Error("The answer is empty.");
    if (item.kind === "approval" && input.answer !== "approve" && input.answer !== "deny") {
      throw new Error(`Request #${id} needs "approve" or "deny".`);
    }
    db.prepare(
      "UPDATE escalations SET status = 'answered', answer = ?, note = ?, answered_at = ? WHERE id = ?",
    ).run(input.answer, input.note, now.toISOString(), id);
    if (item.kind === "question" && input.remember) saveDecision(db, item, input, now);
    return mustGet(db, id);
  });
}

function saveDecision(db: Db, item: Escalation, input: AnswerInput, now: Date): void {
  const key = questionKey(item.question);
  db.prepare(
    "UPDATE decisions SET retired_at = ? WHERE project = ? AND question_key = ? AND retired_at IS NULL",
  ).run(now.toISOString(), item.project, key);
  db.prepare(
    `INSERT INTO decisions
       (project, question, question_key, answer, note, risk, escalation_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    item.project,
    item.question,
    key,
    input.answer,
    input.note,
    item.risk,
    item.id,
    now.toISOString(),
  );
}

/** Answers a loop run has not been given yet. */
export function undeliveredAnswers(db: Db, loopRunId: number): Escalation[] {
  return (
    db
      .prepare(
        `SELECT * FROM escalations
         WHERE loop_run_id = ? AND status = 'answered' AND used_at IS NULL ORDER BY id`,
      )
      .all(loopRunId) as unknown as EscalationRow[]
  ).map(toEscalation);
}

/** Marks an answer as handed to the agent. An approval stays unspent until its call runs. */
export function markDelivered(db: Db, id: number, now: Date): void {
  db.prepare(
    `UPDATE escalations SET used_at = ?
     WHERE id = ? AND used_at IS NULL AND NOT (kind = 'approval' AND answer = 'approve')`,
  ).run(now.toISOString(), id);
}

export function cancelEscalation(db: Db, id: number, now: Date): boolean {
  const { changes } = db
    .prepare(
      "UPDATE escalations SET status = 'cancelled', answered_at = ? WHERE id = ? AND status = 'open'",
    )
    .run(now.toISOString(), id);
  return Number(changes) === 1;
}

export interface EscalationFilter {
  project?: string;
  status?: Escalation["status"];
  loopRunId?: number;
}

export function listEscalations(db: Db, filter: EscalationFilter = {}): Escalation[] {
  const rows = db
    .prepare(
      `SELECT * FROM escalations
       WHERE (:project IS NULL OR project = :project)
         AND (:status IS NULL OR status = :status)
         AND (:loop IS NULL OR loop_run_id = :loop)
       ORDER BY id`,
    )
    .all({
      project: filter.project ?? null,
      status: filter.status ?? null,
      loop: filter.loopRunId ?? null,
    });
  return (rows as unknown as EscalationRow[]).map(toEscalation);
}

export function getEscalation(db: Db, id: number): Escalation | null {
  const row = db.prepare("SELECT * FROM escalations WHERE id = ?").get(id);
  return row ? toEscalation(row as unknown as EscalationRow) : null;
}

function mustGet(db: Db, id: number): Escalation {
  return getEscalation(db, id) as Escalation;
}

export function listDecisions(db: Db, project: string): Decision[] {
  const rows = db
    .prepare("SELECT * FROM decisions WHERE project = ? AND retired_at IS NULL ORDER BY id DESC")
    .all(project);
  return (rows as unknown as DecisionRow[]).map(toDecision);
}

export function retireDecision(db: Db, id: number, now: Date): boolean {
  const { changes } = db
    .prepare("UPDATE decisions SET retired_at = ? WHERE id = ? AND retired_at IS NULL")
    .run(now.toISOString(), id);
  return Number(changes) === 1;
}

function liveDecision(db: Db, project: string, key: string): Decision | null {
  const row = db
    .prepare(
      "SELECT * FROM decisions WHERE project = ? AND question_key = ? AND retired_at IS NULL",
    )
    .get(project, key);
  return row ? toDecision(row as unknown as DecisionRow) : null;
}

/** Two questions match when they differ only in case, spacing or closing punctuation. */
export function questionKey(question: string): string {
  return question
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\s.?!]+$/, "");
}

interface EscalationRow {
  id: number;
  project: string;
  session_id: string | null;
  loop_run_id: number | null;
  kind: Escalation["kind"];
  question: string;
  options: string;
  recommended: string | null;
  risk: Risk;
  context: string | null;
  action_tool: string | null;
  action_hash: string | null;
  action_preview: string | null;
  status: Escalation["status"];
  answer: string | null;
  note: string | null;
  created_at: string;
  answered_at: string | null;
  used_at: string | null;
}

function toEscalation(row: EscalationRow): Escalation {
  return {
    id: row.id,
    project: row.project,
    sessionId: row.session_id,
    loopRunId: row.loop_run_id,
    kind: row.kind,
    question: row.question,
    options: JSON.parse(row.options) as string[],
    recommended: row.recommended,
    risk: row.risk,
    context: row.context,
    actionTool: row.action_tool,
    actionHash: row.action_hash,
    actionPreview: row.action_preview,
    status: row.status,
    answer: row.answer,
    note: row.note,
    createdAt: row.created_at,
    answeredAt: row.answered_at,
    usedAt: row.used_at,
  };
}

interface DecisionRow {
  id: number;
  project: string;
  question: string;
  question_key: string;
  answer: string;
  note: string | null;
  risk: Risk;
  escalation_id: number | null;
  created_at: string;
  retired_at: string | null;
}

function toDecision(row: DecisionRow): Decision {
  return {
    id: row.id,
    project: row.project,
    question: row.question,
    questionKey: row.question_key,
    answer: row.answer,
    note: row.note,
    risk: row.risk,
    escalationId: row.escalation_id,
    createdAt: row.created_at,
    retiredAt: row.retired_at,
  };
}
