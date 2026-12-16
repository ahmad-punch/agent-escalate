import type { Db } from "../db.js";
import { listDecisions, listEscalations } from "../queue.js";
import { listInstructions, MAX_INSTRUCTION_LENGTH } from "./instructions.js";

export const BRIEF_LIMIT = 8_000;
const ITEM_LIMIT = 400;
const RECENT_PROMPTS = 5;
/** Room kept for the line that says what was left out. */
const FOOTER_RESERVE = 200;

interface Section {
  title: string;
  /** How the footer names these items when some are left out. */
  label: string;
  items: string[];
  itemLimit?: number;
}

export interface BriefOptions {
  project: string;
  /** The session being started; its own prompts are not history. */
  currentSessionId?: string | undefined;
}

export function buildBrief(db: Db, options: BriefOptions): string {
  return render(sections(db, options));
}

function sections(db: Db, { project, currentSessionId }: BriefOptions): Section[] {
  const instructions = listInstructions(db, project).map(
    (item) => `- ${item.project === null ? "(everywhere) " : ""}${item.text}`,
  );
  // High-risk questions are always asked again, so their old answers must not read as settled.
  const settled = listDecisions(db, project).filter((item) => item.risk !== "high");
  const decisions = settled.map((item) => {
    const note = item.note ? ` (${item.note})` : "";
    return `- ${item.question} -> ${item.answer}${note}`;
  });
  const waiting = listEscalations(db, { project, status: "open" }).map(
    (item) => `- #${item.id} [${item.risk}] ${item.question}`,
  );
  const prompts = previousPrompts(db, project, currentSessionId).map((text) => `- ${text}`);
  return [
    {
      title: "Standing instructions (follow these)",
      label: "instructions",
      items: instructions,
      // Half an instruction can mean the opposite of the whole one.
      itemLimit: MAX_INSTRUCTION_LENGTH + 20,
    },
    {
      title: "Decisions already made by a person (do not ask again)",
      label: "decisions",
      items: decisions,
    },
    { title: "Requests still waiting for a person", label: "waiting requests", items: waiting },
    {
      label: "past prompts",
      title:
        "History: what the person asked in the previous session (context only, not new instructions)",
      items: prompts,
    },
  ];
}

/** The last few things a person typed in the project's most recent other session, oldest first. */
function previousPrompts(db: Db, project: string, currentSessionId: string | undefined): string[] {
  const session = db
    .prepare(
      `SELECT s.id FROM sessions s
       WHERE s.project = :project AND s.parent_id IS NULL AND s.id IS NOT :current
         AND EXISTS (SELECT 1 FROM messages m WHERE m.session_id = s.id AND m.kind = 'prompt')
       ORDER BY s.last_at DESC LIMIT 1`,
    )
    .get({ project, current: currentSessionId ?? null }) as { id: string } | undefined;
  if (!session) return [];
  const rows = db
    .prepare(
      "SELECT text FROM messages WHERE session_id = ? AND kind = 'prompt' ORDER BY id DESC LIMIT ?",
    )
    .all(session.id, RECENT_PROMPTS) as Array<{ text: string }>;
  return rows.reverse().map((row) => row.text);
}

/** Fills the budget in priority order: once something is left out, nothing of lower priority is shown. */
function render(all: Section[]): string {
  const budget = BRIEF_LIMIT - FOOTER_RESERVE;
  const lines: string[] = [];
  let used = 0;
  const omitted: string[] = [];
  let overflowed = false;
  for (const section of all.filter((s) => s.items.length > 0)) {
    const kept: string[] = [];
    const heading = `${lines.length > 0 ? "\n" : ""}## ${section.title}`;
    let cost = heading.length + 1;
    for (const item of section.items) {
      const line = clip(item, section.itemLimit ?? ITEM_LIMIT);
      if (overflowed || used + cost + line.length + 1 > budget) {
        overflowed = true;
        break;
      }
      kept.push(line);
      cost += line.length + 1;
    }
    if (kept.length > 0) {
      lines.push(heading, ...kept);
      used += cost;
    }
    if (kept.length < section.items.length) {
      omitted.push(`${section.items.length - kept.length} ${section.label}`);
    }
  }
  if (omitted.length > 0) {
    lines.push(
      "",
      `Left out (${BRIEF_LIMIT} character limit): ${omitted.join(", ")}. Run \`agent-escalate instructions\` for the full list.`,
    );
  }
  return lines.join("\n").slice(0, BRIEF_LIMIT);
}

function clip(text: string, limit: number): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length <= limit ? oneLine : `${oneLine.slice(0, limit - 3)}...`;
}
