import type { Escalation } from "./types.js";

const BIDI_AND_SEPARATORS = new Set([
  0x2028, 0x2029, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068,
  0x2069,
]);

/**
 * Agent-supplied text with terminal control characters made visible, so it cannot move the
 * cursor, recolour the screen or reorder what a person reads. Newlines and tabs stay.
 */
export function safeText(text: string): string {
  let out = "";
  for (const char of text) {
    const code = char.codePointAt(0) as number;
    const isControl =
      (code < 0x20 && code !== 0x0a && code !== 0x09) || (code >= 0x7f && code <= 0x9f);
    if (isControl || BIDI_AND_SEPARATORS.has(code)) {
      out +=
        code < 0x100
          ? `\\x${code.toString(16).padStart(2, "0")}`
          : `\\u${code.toString(16).padStart(4, "0")}`;
    } else out += char;
  }
  return out;
}

function oneLine(text: string): string {
  return safeText(text)
    .replace(/\s*\n\s*/g, " ")
    .trim();
}

function indented(text: string, spaces = 4): string {
  const pad = " ".repeat(spaces);
  return safeText(text)
    .split("\n")
    .map((line) => `${pad}${line}`.trimEnd())
    .join("\n");
}

export function ageOf(iso: string, now: Date): string {
  const minutes = Math.max(0, Math.floor((now.getTime() - Date.parse(iso)) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 60 * 48) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / (60 * 24))}d ago`;
}

/** What a person answers with, for the line under a request. */
export function replyHint(item: Escalation): string {
  if (item.kind === "approval") return `agent-escalate answer ${item.id} approve|deny`;
  const choices =
    item.options.length > 0 ? `1-${item.options.length} or your own answer` : "<answer>";
  return `agent-escalate answer ${item.id} ${choices}`;
}

/** One request as the inbox shows it. Every agent-supplied field is made safe. */
export function renderRequest(
  item: Escalation,
  now: Date,
  options: { showProject?: boolean } = {},
): string {
  const where = options.showProject ? `  ${oneLine(item.project)}` : "";
  const run = item.loopRunId === null ? "" : `  loop run ${item.loopRunId}`;
  const lines = [
    `#${item.id}  ${item.risk.toUpperCase()}  ${item.kind}  ${ageOf(item.createdAt, now)}${run}${where}`,
    `    ${oneLine(item.question)}`,
  ];
  if (item.kind === "approval") {
    if (item.context) lines.push(`    Why: ${oneLine(item.context)}`);
    lines.push("    Exact call:", indented(item.actionPreview ?? "(no preview)", 8));
  } else {
    if (item.context) lines.push("    Context:", indented(item.context, 8));
    if (item.options.length > 0) {
      lines.push(
        `    Options: ${item.options.map((option, i) => `${i + 1}) ${oneLine(option)}`).join("  ")}`,
      );
    }
    if (item.recommended) lines.push(`    Recommended: ${oneLine(item.recommended)}`);
  }
  lines.push(`    Reply: ${replyHint(item)}`);
  return lines.join("\n");
}

/** A request with everything known about it, for `show`. */
export function renderDetail(item: Escalation, now: Date): string {
  const lines = [
    renderRequest(item, now),
    "",
    `    Project: ${oneLine(item.project)}`,
    `    Status: ${item.status}`,
  ];
  if (item.sessionId) lines.push(`    Session: ${oneLine(item.sessionId)}`);
  lines.push(`    Filed: ${item.createdAt}`);
  if (item.actionHash) lines.push(`    Call hash: ${item.actionHash.slice(0, 12)}`);
  if (item.answer !== null)
    lines.push(`    Answer: ${oneLine(item.answer)}  (${item.answeredAt ?? ""})`);
  if (item.note) lines.push(`    Note: ${oneLine(item.note)}`);
  if (item.usedAt)
    lines.push(`    ${item.kind === "approval" ? "Spent" : "Delivered"}: ${item.usedAt}`);
  return lines.join("\n");
}
