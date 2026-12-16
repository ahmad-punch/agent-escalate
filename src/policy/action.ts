import { createHash } from "node:crypto";
import { redact } from "../redact.js";

/** Longest preview stored. The person can still see how much was left out. */
export const PREVIEW_LIMIT = 2000;

/** Fields that do not change what a Bash call does, so they must not change its hash. */
const IGNORED_BASH_FIELDS = ["description", "timeout"];

/** JSON with sorted keys, so the same call always serialises the same way. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** Identifies one exact call in one directory. */
export function actionHash(tool: string, input: Record<string, unknown>, cwd: string): string {
  const relevant =
    tool === "Bash"
      ? Object.fromEntries(
          Object.entries(input).filter(([key]) => !IGNORED_BASH_FIELDS.includes(key)),
        )
      : input;
  return createHash("sha256")
    .update(JSON.stringify([tool, canonicalJson(relevant), cwd]))
    .digest("hex");
}

/**
 * What a person sees before approving: secrets hidden and length capped. When either
 * happened the preview says so, with the full length, so nobody approves text they
 * were not shown.
 */
export function buildPreview(tool: string, input: Record<string, unknown>): string {
  const full =
    tool === "Bash" && typeof input.command === "string" ? input.command : canonicalJson(input);
  const safe = redact(full);
  const shown = safe.slice(0, PREVIEW_LIMIT);
  const notes: string[] = [];
  if (safe !== full) notes.push("secrets were hidden in this preview");
  if (safe.length > shown.length) {
    notes.push(
      `showing the first ${shown.length} of ${full.length} characters; approving allows the whole call`,
    );
  }
  return notes.length === 0 ? shown : `${shown}\n[${notes.join("; ")}]`;
}
