import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { encodeProjectDir } from "../src/record/transcripts.js";

export const tempDir = (): string => realpathSync(mkdtempSync(join(tmpdir(), "agent-escalate-")));

let counter = 0;
const nextUuid = () => `uuid-${++counter}`;

export interface RecordFields {
  cwd: string;
  at?: string;
  uuid?: string;
}

export function userText(text: string | unknown[], fields: RecordFields, extra = {}): string {
  return JSON.stringify({
    type: "user",
    uuid: fields.uuid ?? nextUuid(),
    timestamp: fields.at ?? "2026-12-01T09:00:00.000Z",
    cwd: fields.cwd,
    gitBranch: "main",
    origin: { kind: "human" },
    message: { role: "user", content: text },
    ...extra,
  });
}

export function toolResult(content: unknown, fields: RecordFields): string {
  return JSON.stringify({
    type: "user",
    uuid: fields.uuid ?? nextUuid(),
    timestamp: fields.at ?? "2026-12-01T09:00:01.000Z",
    cwd: fields.cwd,
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "t1", content }],
    },
  });
}

export function assistant(blocks: unknown[], fields: RecordFields): string {
  return JSON.stringify({
    type: "assistant",
    uuid: fields.uuid ?? nextUuid(),
    timestamp: fields.at ?? "2026-12-01T09:00:02.000Z",
    cwd: fields.cwd,
    message: { role: "assistant", model: "claude-test", content: blocks },
  });
}

/** `<root>/<encoded project>/<session>.jsonl`, written whole. Returns the file path. */
export function writeTranscript(
  root: string,
  project: string,
  sessionId: string,
  lines: string[],
): string {
  const path = join(root, encodeProjectDir(project), `${sessionId}.jsonl`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.map((line) => `${line}\n`).join(""));
  return path;
}

export function writeSubagentTranscript(
  root: string,
  project: string,
  sessionId: string,
  agent: string,
  lines: string[],
): string {
  const path = join(root, encodeProjectDir(project), sessionId, "subagents", `${agent}.jsonl`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.map((line) => `${line}\n`).join(""));
  return path;
}

export function append(path: string, text: string): void {
  appendFileSync(path, text);
}
