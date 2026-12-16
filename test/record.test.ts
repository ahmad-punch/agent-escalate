import { appendFileSync, truncateSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { parseRecord } from "../src/record/parse.js";
import { syncTranscripts } from "../src/record/sync.js";
import { findTranscripts } from "../src/record/transcripts.js";
import {
  append,
  assistant,
  tempDir,
  toolResult,
  userText,
  writeSubagentTranscript,
  writeTranscript,
} from "./transcripts.js";

const NOW = new Date("2026-12-16T10:00:00.000Z");
const options = { subagent: false, fallbackId: "@0", fallbackAt: NOW.toISOString() };
const SECRET = "sk-abcdefghijklmnopqrstuvwxyz0123456789";

async function syncAll(db: ReturnType<typeof openDb>, root: string, project?: string) {
  return syncTranscripts(db, findTranscripts(root, project), { now: NOW });
}

function rows(db: ReturnType<typeof openDb>, sql: string): Array<Record<string, unknown>> {
  return db.prepare(sql).all() as Array<Record<string, unknown>>;
}

describe("parseRecord", () => {
  const cwd = "/work/app";

  it("labels a human turn as a prompt and ignores unknown record types", () => {
    const parsed = parseRecord(userText("fix the build", { cwd, uuid: "u1" }), options);
    expect(parsed?.messages).toEqual([
      {
        uid: "u1:0",
        role: "user",
        kind: "prompt",
        text: "fix the build",
        at: "2026-12-01T09:00:00.000Z",
      },
    ]);
    expect(parseRecord(JSON.stringify({ type: "queue-operation" }), options)).toBeNull();
    expect(parseRecord("[1,2]", options)).toBeNull();
  });

  it("throws on a line that is not JSON", () => {
    expect(() => parseRecord("{broken", options)).toThrow(SyntaxError);
  });

  it("does not call machine-written user text a prompt", () => {
    const kinds = (text: string, extra = {}) =>
      parseRecord(userText(text, { cwd }, extra), options)?.messages.map((m) => m.kind);
    expect(kinds("<system-reminder>be careful</system-reminder>")).toEqual([]);
    expect(kinds("note", { isMeta: true })).toEqual([]);
    expect(
      kinds("<task-notification>done</task-notification>", {
        origin: { kind: "task-notification" },
      }),
    ).toEqual(["text"]);
    expect(kinds("hello", { origin: { kind: "peer" } })).toEqual(["text"]);
    expect(kinds("<command-name>/clear</command-name>", { origin: undefined })).toEqual(["text"]);
    expect(kinds("<local-command-stdout>ok</local-command-stdout>", { origin: undefined })).toEqual(
      ["text"],
    );
    expect(kinds("[Request interrupted by user]")).toEqual(["text"]);
    expect(kinds("a real request")).toEqual(["prompt"]);
  });

  it("gives every block its own uid", () => {
    const line = assistant(
      [
        { type: "thinking", thinking: "private" },
        { type: "text", text: "Looking." },
        { type: "tool_use", name: "Read", input: { file_path: "/a/b.ts" } },
      ],
      { cwd, uuid: "a1" },
    );
    const messages = parseRecord(line, options)?.messages ?? [];
    expect(messages.map((m) => [m.uid, m.kind, m.text])).toEqual([
      ["a1:1", "text", "Looking."],
      ["a1:2", "tool_use", 'Read {"file_path":"/a/b.ts"}'],
    ]);
  });

  it("keeps text from tool results made of blocks and marks images", () => {
    const line = toolResult([{ type: "text", text: "output" }, { type: "image" }], { cwd });
    expect(parseRecord(line, options)?.messages[0]?.text).toBe("output\n[image]");
  });

  it("redacts before storing and cuts long tool results afterwards", () => {
    const long = `${"x".repeat(3_990)} ${SECRET} tail`;
    const [result] = parseRecord(toolResult(long, { cwd }), options)?.messages ?? [];
    expect(result?.text).not.toContain("sk-");
    expect(result?.text.length).toBeLessThan(4_100);
    expect(result?.text).toMatch(/\[truncated, \d+ more characters\]$/);
    expect(result?.text).not.toMatch(/\[redacted api$/);
  });

  it("redacts secrets in prompts, replies and tool input", () => {
    const text = (line: string) => parseRecord(line, options)?.messages[0]?.text ?? "";
    expect(text(userText(`use ${SECRET} now`, { cwd }))).not.toContain(SECRET);
    expect(text(assistant([{ type: "text", text: `key ${SECRET}` }], { cwd }))).not.toContain(
      SECRET,
    );
    expect(
      text(
        assistant(
          [
            {
              type: "tool_use",
              name: "Bash",
              input: { command: `curl -H "Authorization: Bearer ${"a".repeat(30)}"` },
            },
          ],
          { cwd },
        ),
      ),
    ).not.toContain("a".repeat(30));
  });

  it("shortens long strings inside tool input", () => {
    const line = assistant(
      [{ type: "tool_use", name: "Write", input: { content: "y".repeat(5_000) } }],
      { cwd },
    );
    const text = parseRecord(line, options)?.messages[0]?.text ?? "";
    expect(text.length).toBeLessThan(700);
  });

  it("skips synthetic assistant turns", () => {
    const line = JSON.stringify({
      type: "assistant",
      uuid: "s1",
      message: {
        model: "<synthetic>",
        content: [{ type: "text", text: "No response requested." }],
      },
    });
    expect(parseRecord(line, options)?.messages).toEqual([]);
  });
});

describe("mixed and machine-written turns", () => {
  const fields = { cwd: "/w" };

  it("keeps what a person typed beside a reminder", () => {
    const line = userText("<system-reminder>\nrules\n</system-reminder>\nship it", fields);
    expect(parseRecord(line, options)?.messages).toMatchObject([
      { kind: "prompt", text: "ship it" },
    ]);
  });

  it("does not take a compaction summary for a prompt", () => {
    const line = userText("This session continues...", fields, { isCompactSummary: true });
    expect(parseRecord(line, options)?.messages).toMatchObject([{ kind: "text" }]);
  });
});

describe("syncTranscripts", () => {
  it("keeps records without a uuid from different sessions apart", async () => {
    const db = openDb(":memory:");
    const root = tempDir();
    const line = userText("hello", { cwd: "/w" }).replace(/"uuid":"[^"]*",/, "");
    writeTranscript(root, "/w", "s1", [line]);
    writeTranscript(root, "/w", "s2", [line]);
    const report = await syncTranscripts(db, findTranscripts(root), { now: NOW });
    expect(report.messages).toBe(2);
  });

  it("records sessions and messages and reports counts", async () => {
    const root = tempDir();
    const project = tempDir();
    writeTranscript(root, project, "s1", [
      userText("add a login page", { cwd: project }),
      assistant([{ type: "text", text: "On it." }], { cwd: project }),
      JSON.stringify({ type: "file-history-snapshot" }),
    ]);
    const db = openDb(":memory:");
    const report = await syncAll(db, root);
    expect(report).toMatchObject({ sessions: 1, messages: 2, skippedLines: 0, unreadable: [] });
    expect(
      rows(db, "SELECT id, project, source, parent_id, branch, started_at FROM sessions"),
    ).toEqual([
      {
        id: "s1",
        project,
        source: "claude-code",
        parent_id: null,
        branch: "main",
        started_at: "2026-12-01T09:00:00.000Z",
      },
    ]);
    expect(rows(db, "SELECT role, kind, text FROM messages ORDER BY id")).toEqual([
      { role: "user", kind: "prompt", text: "add a login page" },
      { role: "assistant", kind: "text", text: "On it." },
    ]);
  });

  it("stores no secret anywhere in the database", async () => {
    const root = tempDir();
    const project = tempDir();
    writeTranscript(root, project, "s1", [
      userText(`token is ${SECRET}`, { cwd: project }),
      toolResult(`export KEY=${SECRET}`, { cwd: project }),
      assistant([{ type: "tool_use", name: "Bash", input: { command: `echo ${SECRET}` } }], {
        cwd: project,
      }),
    ]);
    const db = openDb(":memory:");
    await syncAll(db, root);
    const all = rows(db, "SELECT text FROM messages")
      .map((r) => r.text)
      .join("\n");
    expect(all).not.toContain(SECRET);
    expect(all).toContain("[redacted api key]");
  });

  it("is idempotent when nothing changed", async () => {
    const root = tempDir();
    const project = tempDir();
    writeTranscript(root, project, "s1", [userText("hello", { cwd: project })]);
    const db = openDb(":memory:");
    await syncAll(db, root);
    const again = await syncAll(db, root);
    expect(again).toMatchObject({ sessions: 0, messages: 0, skippedLines: 0 });
    expect(rows(db, "SELECT count(*) AS n FROM messages")).toEqual([{ n: 1 }]);
  });

  it("reads only what was appended", async () => {
    const root = tempDir();
    const project = tempDir();
    const path = writeTranscript(root, project, "s1", [userText("first", { cwd: project })]);
    const db = openDb(":memory:");
    await syncAll(db, root);
    append(path, `${userText("second", { cwd: project })}\n`);
    const report = await syncAll(db, root);
    expect(report).toMatchObject({ sessions: 1, messages: 1 });
    expect(rows(db, "SELECT text FROM messages ORDER BY id").map((r) => r.text)).toEqual([
      "first",
      "second",
    ]);
  });

  it("leaves a partly written last line for next time", async () => {
    const root = tempDir();
    const project = tempDir();
    const path = writeTranscript(root, project, "s1", [userText("complete", { cwd: project })]);
    const half = userText("unfinished", { cwd: project });
    append(path, half.slice(0, 40));
    const db = openDb(":memory:");
    const first = await syncAll(db, root);
    expect(first).toMatchObject({ messages: 1, skippedLines: 0 });
    append(path, `${half.slice(40)}\n`);
    const second = await syncAll(db, root);
    expect(second).toMatchObject({ messages: 1, skippedLines: 0 });
    expect(rows(db, "SELECT text FROM messages ORDER BY id").map((r) => r.text)).toEqual([
      "complete",
      "unfinished",
    ]);
  });

  it("counts a malformed line and carries on", async () => {
    const root = tempDir();
    const project = tempDir();
    writeTranscript(root, project, "s1", [
      userText("before", { cwd: project }),
      '{"type":"user", oops',
      userText("after", { cwd: project }),
    ]);
    const db = openDb(":memory:");
    const report = await syncAll(db, root);
    expect(report).toMatchObject({ messages: 2, skippedLines: 1 });
  });

  it("re-reads a file that shrank without duplicating messages", async () => {
    const root = tempDir();
    const project = tempDir();
    const keep = userText("kept", { cwd: project, uuid: "k1" });
    const path = writeTranscript(root, project, "s1", [
      keep,
      userText("dropped", { cwd: project, uuid: "d1" }),
    ]);
    const db = openDb(":memory:");
    await syncAll(db, root);
    writeFileSync(path, `${keep}\n`);
    const report = await syncAll(db, root);
    expect(report.messages).toBe(0);
    expect(rows(db, "SELECT count(*) AS n FROM messages")).toEqual([{ n: 2 }]);
    expect(rows(db, "SELECT bytes_read FROM sessions")[0]?.bytes_read).toBe(
      Buffer.byteLength(`${keep}\n`),
    );
    const added = userText("new after rewrite", { cwd: project });
    appendFileSync(path, `${added}\n`);
    expect(await syncAll(db, root)).toMatchObject({ messages: 1 });
  });

  it("handles a file truncated to nothing", async () => {
    const root = tempDir();
    const project = tempDir();
    const path = writeTranscript(root, project, "s1", [userText("hello", { cwd: project })]);
    const db = openDb(":memory:");
    await syncAll(db, root);
    truncateSync(path, 0);
    expect(await syncAll(db, root)).toMatchObject({ messages: 0, unreadable: [] });
  });

  it("stores subagent transcripts with their parent", async () => {
    const root = tempDir();
    const project = tempDir();
    writeTranscript(root, project, "main", [userText("go", { cwd: project })]);
    writeSubagentTranscript(root, project, "main", "agent-a1", [
      userText("research the cache", { cwd: project, origin: undefined } as never),
      assistant([{ type: "text", text: "found it" }], { cwd: project }),
    ]);
    const db = openDb(":memory:");
    const report = await syncAll(db, root);
    expect(report.sessions).toBe(2);
    expect(rows(db, "SELECT id, parent_id FROM sessions ORDER BY id")).toEqual([
      { id: "main", parent_id: null },
      { id: "main:agent-a1", parent_id: "main" },
    ]);
    expect(
      rows(db, "SELECT kind FROM messages WHERE session_id = 'main:agent-a1' ORDER BY id"),
    ).toEqual([{ kind: "text" }, { kind: "text" }]);
  });

  it("reports an unreadable file and still records the others", async () => {
    const root = tempDir();
    const project = tempDir();
    const path = writeTranscript(root, project, "good", [userText("fine", { cwd: project })]);
    const files = findTranscripts(root);
    const missing = {
      ...(files[0] as (typeof files)[number]),
      path: `${path}.gone`,
      sessionId: "gone",
    };
    const db = openDb(":memory:");
    const report = await syncTranscripts(db, [missing, ...files], { now: NOW });
    expect(report.unreadable).toHaveLength(1);
    expect(report.messages).toBe(1);
  });

  it("stops at the deadline but keeps what it read", async () => {
    const root = tempDir();
    const project = tempDir();
    writeTranscript(root, project, "s1", [userText("hello", { cwd: project })]);
    const db = openDb(":memory:");
    const report = await syncTranscripts(db, findTranscripts(root), {
      now: NOW,
      deadline: Date.now() - 1,
    });
    expect(report).toMatchObject({ messages: 0, timedOut: true });
  });

  it("finds only the named project's transcripts", async () => {
    const root = tempDir();
    const mine = tempDir();
    const other = tempDir();
    writeTranscript(root, mine, "a", [userText("mine", { cwd: mine })]);
    writeTranscript(root, other, "b", [userText("theirs", { cwd: other })]);
    const db = openDb(":memory:");
    await syncAll(db, root, mine);
    expect(rows(db, "SELECT id FROM sessions")).toEqual([{ id: "a" }]);
  });

  it("assigns a project from the record's working directory", async () => {
    const root = tempDir();
    const project = tempDir();
    writeTranscript(root, project, "s1", [userText("hello", { cwd: project })]);
    const db = openDb(":memory:");
    await syncAll(db, root);
    expect(rows(db, "SELECT project FROM sessions")).toEqual([{ project }]);
  });
});
