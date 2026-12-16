import type { Db } from "../db.js";
import { redact } from "../redact.js";
import type { Instruction } from "../types.js";

interface InstructionRow {
  id: number;
  project: string | null;
  text: string;
  created_at: string;
  retired_at: string | null;
}

export const MAX_INSTRUCTION_LENGTH = 1_000;

/** Saves a standing instruction. Saying the same thing twice in one scope keeps one copy. */
export function addInstruction(
  db: Db,
  input: { text: string; project: string | null },
  now: Date,
): { instruction: Instruction; created: boolean } {
  const text = redact(input.text).replace(/\s+/g, " ").trim();
  if (text === "") throw new Error("An instruction needs some text.");
  if (text.length > MAX_INSTRUCTION_LENGTH) {
    throw new Error(
      `An instruction is limited to ${MAX_INSTRUCTION_LENGTH} characters; this one has ${text.length}.`,
    );
  }
  const existing = db
    .prepare("SELECT * FROM instructions WHERE project IS ? AND text = ? AND retired_at IS NULL")
    .get(input.project, text);
  if (existing)
    return { instruction: toInstruction(existing as unknown as InstructionRow), created: false };
  const { lastInsertRowid } = db
    .prepare("INSERT INTO instructions (project, text, created_at) VALUES (?, ?, ?)")
    .run(input.project, text, now.toISOString());
  const row = db.prepare("SELECT * FROM instructions WHERE id = ?").get(Number(lastInsertRowid));
  return { instruction: toInstruction(row as unknown as InstructionRow), created: true };
}

/** Live instructions that apply to `project`: global ones first, then its own, oldest first. */
export function listInstructions(db: Db, project: string): Instruction[] {
  const rows = db
    .prepare(
      `SELECT * FROM instructions
       WHERE retired_at IS NULL AND (project IS NULL OR project = ?)
       ORDER BY project IS NOT NULL, id`,
    )
    .all(project);
  return (rows as unknown as InstructionRow[]).map(toInstruction);
}

export function retireInstruction(db: Db, id: number, now: Date): boolean {
  const { changes } = db
    .prepare("UPDATE instructions SET retired_at = ? WHERE id = ? AND retired_at IS NULL")
    .run(now.toISOString(), id);
  return Number(changes) === 1;
}

function toInstruction(row: InstructionRow): Instruction {
  return {
    id: row.id,
    project: row.project,
    text: row.text,
    createdAt: row.created_at,
    retiredAt: row.retired_at,
  };
}
