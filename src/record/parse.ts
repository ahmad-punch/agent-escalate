import { redact } from "../redact.js";

export type MessageRole = "user" | "assistant";
export type MessageKind = "prompt" | "text" | "tool_use" | "tool_result";

export interface RecordedMessage {
  uid: string;
  role: MessageRole;
  kind: MessageKind;
  text: string;
  at: string;
}

export interface ParsedRecord {
  cwd: string | null;
  branch: string | null;
  at: string | null;
  messages: RecordedMessage[];
}

export interface ParseOptions {
  /** Subagent transcripts have no human typing in them: their "user" turns are the parent's brief. */
  subagent: boolean;
  /** Used for a record that carries no uuid, so its messages still get stable uids. */
  fallbackId: string;
  /** Timestamp for a record that has none. */
  fallbackAt: string;
}

/** Tool output is bulky and rarely worth searching past its opening. */
const TOOL_LIMIT = 4_000;
const TEXT_LIMIT = 20_000;
const INPUT_VALUE_LIMIT = 500;

type Block = Record<string, unknown>;

/** Machine-written wrappers Claude Code puts inside user turns. None of them is something a person typed. */
const INJECTED_PREFIXES = ["<command-name>", "<command-message>"];
const REMINDER = /<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder\b[^>]*>/g;
const COMMAND_OUTPUT_PREFIX = /^<(?:local-command-|bash-std)/;
const INTERRUPT_PREFIX = "[Request interrupted";

/**
 * Turns one transcript line into messages. Returns null for record types that are not
 * conversation turns, and throws SyntaxError for a line that is not JSON.
 */
export function parseRecord(line: string, options: ParseOptions): ParsedRecord | null {
  const record: unknown = JSON.parse(line);
  if (!isObject(record) || (record.type !== "user" && record.type !== "assistant")) return null;
  const message = isObject(record.message) ? record.message : {};
  const role: MessageRole = record.type;
  const base = typeof record.uuid === "string" ? record.uuid : options.fallbackId;
  const at = asString(record.timestamp);
  const stamped = at ?? options.fallbackAt;
  const blocks = toBlocks(message.content);
  const messages: RecordedMessage[] = [];
  blocks.forEach((block, index) => {
    const entry =
      role === "user"
        ? userEntry(block, record, options)
        : assistantEntry(block, message.model === "<synthetic>");
    if (entry) {
      messages.push({
        uid: `${base}:${index}`,
        role,
        kind: entry.kind,
        text: entry.text,
        at: stamped,
      });
    }
  });
  return { cwd: asString(record.cwd), branch: asString(record.gitBranch), at, messages };
}

function toBlocks(content: unknown): Block[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? content.filter(isObject) : [];
}

interface Entry {
  kind: MessageKind;
  text: string;
}

function userEntry(block: Block, record: Block, options: ParseOptions): Entry | null {
  if (block.type === "tool_result") return finish("tool_result", toolResultText(block.content));
  if (block.type !== "text" || typeof block.text !== "string") return null;
  if (record.isMeta === true) return null;
  // A reminder can share a turn with what the person typed, so drop only the reminder.
  const text = block.text.replace(REMINDER, "");
  const trimmed = text.trimStart();
  const injected =
    INJECTED_PREFIXES.some((prefix) => trimmed.startsWith(prefix)) ||
    COMMAND_OUTPUT_PREFIX.test(trimmed) ||
    trimmed.startsWith(INTERRUPT_PREFIX);
  const origin = isObject(record.origin) ? record.origin.kind : undefined;
  const machine =
    injected ||
    options.subagent ||
    record.isCompactSummary === true ||
    (origin !== undefined && origin !== "human");
  return finish(machine ? "text" : "prompt", text);
}

function assistantEntry(block: Block, synthetic: boolean): Entry | null {
  if (synthetic) return null;
  if (block.type === "text" && typeof block.text === "string") return finish("text", block.text);
  if (block.type === "tool_use") {
    return finish("tool_use", `${asString(block.name) ?? "tool"} ${compactInput(block.input)}`);
  }
  return null;
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(isObject)
    .map((part) => (part.type === "text" && typeof part.text === "string" ? part.text : "[image]"))
    .join("\n");
}

/** Input as one line of JSON with each long string shortened, so a written file does not become a row. */
function compactInput(input: unknown): string {
  const json = JSON.stringify(input ?? {}, (_key, value: unknown) =>
    typeof value === "string" ? shorten(redact(value), INPUT_VALUE_LIMIT) : value,
  );
  return json ?? "{}";
}

/** Redacts first and cuts second, so a cut can never leave the front half of a secret. */
function finish(kind: MessageKind, raw: string): Entry | null {
  const redacted = redact(raw).trim();
  if (redacted === "") return null;
  return {
    kind,
    text: shorten(redacted, kind === "prompt" || kind === "text" ? TEXT_LIMIT : TOOL_LIMIT),
  };
}

function shorten(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let end = limit;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}\n[truncated, ${text.length - end} more characters]`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}
