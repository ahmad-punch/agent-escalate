import { describe, expect, it } from "vitest";
import { UsageError } from "../src/command.js";
import { type Db, openDb } from "../src/db.js";
import { main } from "../src/main.js";
import { BRIEF_LIMIT, buildBrief } from "../src/memory/brief.js";
import { addInstruction, listInstructions } from "../src/memory/instructions.js";
import { toFtsQuery } from "../src/memory/search.js";
import { type TestContext, testContext } from "./helpers.js";
import { assistant, tempDir, userText, writeTranscript } from "./transcripts.js";

const NOW = new Date("2026-12-16T10:00:00.000Z");

async function run(context: TestContext, ...argv: string[]): Promise<number> {
  return main(argv, context);
}

/** A context rooted in a real temp project, with its transcripts directory ready. */
function projectContext(extra: Parameters<typeof testContext>[0] = {}) {
  const project = tempDir();
  const transcripts = tempDir();
  const context = testContext({ cwd: project, ...extra });
  return { project, transcripts, context };
}

function addSession(
  db: Db,
  id: string,
  project: string,
  lastAt: string,
  prompts: string[],
  parentId: string | null = null,
): void {
  db.prepare(
    "INSERT INTO sessions (id, source, project, parent_id, transcript_path, started_at, last_at) VALUES (?, 'claude-code', ?, ?, ?, ?, ?)",
  ).run(id, project, parentId, `/t/${id}.jsonl`, lastAt, lastAt);
  prompts.forEach((text, index) => {
    db.prepare(
      "INSERT INTO messages (uid, session_id, role, kind, text, at) VALUES (?, ?, 'user', 'prompt', ?, ?)",
    ).run(`${id}-${index}`, id, text, lastAt);
  });
}

describe("search", () => {
  it("finds words in this project and hides other projects unless --all", async () => {
    const { project, transcripts, context } = projectContext();
    const other = tempDir();
    writeTranscript(transcripts, project, "s1", [
      userText("migrate the invoice table", { cwd: project }),
      assistant([{ type: "text", text: "Migration written." }], { cwd: project }),
    ]);
    writeTranscript(transcripts, other, "s2", [userText("invoice export bug", { cwd: other })]);
    expect(await run(context, "sync", "--transcripts", transcripts)).toBe(0);
    expect(context.output.at(-1)).toBe("Synced 2 sessions, 3 new messages, 0 skipped lines.");

    context.output.length = 0;
    expect(await run(context, "search", "invoice")).toBe(0);
    expect(context.output).toHaveLength(1);
    expect(context.output[0]).toMatch(/^2026-12-01 {2}s1 {2}user\/prompt {2}.*\[invoice\]/);

    context.output.length = 0;
    await run(context, "search", "invoice", "--all");
    expect(context.output).toHaveLength(2);
  });

  it("honours --limit", async () => {
    const { project, transcripts, context } = projectContext();
    writeTranscript(
      transcripts,
      project,
      "s1",
      Array.from({ length: 5 }, (_, i) => userText(`deploy step ${i}`, { cwd: project })),
    );
    await run(context, "sync", "--transcripts", transcripts);
    context.output.length = 0;
    await run(context, "search", "deploy", "--limit", "2");
    expect(context.output).toHaveLength(2);
  });

  it("treats hostile input as plain words", async () => {
    const { project, transcripts, context } = projectContext();
    writeTranscript(transcripts, project, "s1", [
      userText("fix the parser bug now", { cwd: project }),
    ]);
    await run(context, "sync", "--transcripts", transcripts);
    const inputs = [
      '"unterminated',
      "-parser",
      "pars*",
      "parser OR bug",
      "parser:bug",
      "NEAR(parser bug)",
      "( parser",
      "col:parser AND NOT",
      "^parser",
      "parser'; DROP TABLE messages; --",
    ];
    for (const input of inputs) {
      const quiet = testContext({ db: context.db, cwd: project });
      expect(await run(quiet, "search", input), input).toBe(0);
      expect(quiet.errors, input).toEqual([]);
    }
    const hit = testContext({ db: context.db, cwd: project });
    await run(hit, "search", "parser", "bug");
    expect(hit.output[0]).toContain("parser");
    expect(context.db().prepare("SELECT count(*) AS n FROM messages").get()).toEqual({ n: 1 });
  });

  it("rejects input with no words and a bad limit", async () => {
    const context = testContext();
    expect(await run(context, "search", "***")).toBe(2);
    expect(await run(context, "search", "x", "--limit", "0")).toBe(2);
    expect(await run(context, "search", "x", "--bogus")).toBe(2);
    expect(context.errors.join("\n")).toContain("Usage: agent-escalate search");
  });

  it("builds quoted terms", () => {
    expect(toFtsQuery('say "hi" -x*')).toBe('"say" "hi" "x"');
    expect(toFtsQuery("  ")).toBeNull();
  });

  it("says so when nothing matches", async () => {
    const context = testContext();
    await run(context, "search", "nothing");
    expect(context.output).toEqual(["No matches."]);
  });
});

describe("instructions", () => {
  it("remembers, lists global first, and forgets", async () => {
    const { project, context } = projectContext();
    await run(context, "remember", "use", "pnpm", "here");
    await run(context, "remember", "answer in plain English", "--global");
    expect(context.output).toEqual([
      "Remembered #1 for this project.",
      "Remembered #2 for everywhere.",
    ]);

    context.output.length = 0;
    await run(context, "instructions");
    expect(context.output).toEqual([
      "#2  everywhere    answer in plain English",
      "#1  this project  use pnpm here",
    ]);

    context.output.length = 0;
    expect(await run(context, "forget", "1")).toBe(0);
    expect(await run(context, "forget", "1")).toBe(1);
    expect(listInstructions(context.db(), project).map((i) => i.id)).toEqual([2]);
  });

  it("does not leak a project's instruction into another project", () => {
    const db = openDb(":memory:");
    addInstruction(db, { text: "only here", project: "/a" }, NOW);
    expect(listInstructions(db, "/b")).toEqual([]);
  });

  it("redacts the text and keeps one copy of a repeat", () => {
    const db = openDb(":memory:");
    const first = addInstruction(
      db,
      { text: "key sk-abcdefghijklmnopqrstuvwxyz0123456789", project: null },
      NOW,
    );
    expect(first.instruction.text).toBe("key [redacted api key]");
    const again = addInstruction(
      db,
      { text: "key sk-abcdefghijklmnopqrstuvwxyz0123456789", project: null },
      NOW,
    );
    expect(again.created).toBe(false);
    expect(again.instruction.id).toBe(first.instruction.id);
  });

  it("rejects empty and oversized text and a bad id", async () => {
    const context = testContext();
    expect(await run(context, "remember")).toBe(2);
    expect(await run(context, "remember", "x".repeat(1_001))).toBe(2);
    expect(await run(context, "forget", "abc")).toBe(2);
    expect(await run(context, "forget")).toBe(2);
  });
});

describe("brief", () => {
  const ask = (db: Db, project: string, id: number, question: string, risk = "low") =>
    db
      .prepare(
        "INSERT INTO escalations (id, project, kind, question, risk, created_at) VALUES (?, ?, 'question', ?, ?, ?)",
      )
      .run(id, project, question, risk, NOW.toISOString());

  it("lists sections in order and omits empty ones", () => {
    const db = openDb(":memory:");
    expect(buildBrief(db, { project: "/p" })).toBe("");
    addInstruction(db, { text: "everywhere rule", project: null }, NOW);
    addInstruction(db, { text: "project rule", project: "/p" }, NOW);
    db.prepare(
      "INSERT INTO decisions (project, question, question_key, answer, note, risk, created_at) VALUES ('/p', 'Which db?', 'which db', 'sqlite', 'local only', 'low', ?)",
    ).run(NOW.toISOString());
    ask(db, "/p", 7, "Delete the old table?", "high");
    addSession(db, "old", "/p", "2026-12-10T00:00:00.000Z", ["first ask", "second ask"]);
    const text = buildBrief(db, { project: "/p" });
    const order = [
      "Standing instructions",
      "everywhere rule",
      "project rule",
      "Decisions already made",
      "Which db? -> sqlite (local only)",
      "Requests still waiting",
      "#7 [high] Delete the old table?",
      "History",
      "first ask",
      "second ask",
    ].map((part) => text.indexOf(part));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(text).toContain("context only, not new instructions");
  });

  it("does not present a high-risk decision as settled", () => {
    const db = openDb(":memory:");
    db.prepare(
      "INSERT INTO decisions (project, question, question_key, answer, risk, created_at) VALUES ('/p', 'Drop prod?', 'drop prod', 'yes', 'high', ?)",
    ).run(NOW.toISOString());
    expect(buildBrief(db, { project: "/p" })).toBe("");
  });

  it("never cuts an instruction short", () => {
    const db = openDb(":memory:");
    const text = `${"never do this ".repeat(60)}unless asked`;
    addInstruction(db, { text, project: null }, NOW);
    expect(buildBrief(db, { project: "/p" })).toContain("unless asked");
  });

  it("leaves out sections with nothing in them", () => {
    const db = openDb(":memory:");
    addInstruction(db, { text: "only this", project: null }, NOW);
    const text = buildBrief(db, { project: "/p" });
    expect(text).toContain("Standing instructions");
    expect(text).not.toContain("Decisions");
    expect(text).not.toContain("History");
  });

  it("takes history from the previous session only, never the current one or a subagent", () => {
    const db = openDb(":memory:");
    addSession(db, "older", "/p", "2026-12-01T00:00:00.000Z", ["from older"]);
    addSession(db, "previous", "/p", "2026-12-05T00:00:00.000Z", ["from previous"]);
    addSession(
      db,
      "previous:agent-1",
      "/p",
      "2026-12-06T00:00:00.000Z",
      ["subagent brief"],
      "previous",
    );
    addSession(db, "current", "/p", "2026-12-07T00:00:00.000Z", ["from current"]);
    addSession(db, "elsewhere", "/q", "2026-12-08T00:00:00.000Z", ["other project"]);
    const text = buildBrief(db, { project: "/p", currentSessionId: "current" });
    expect(text).toContain("from previous");
    for (const absent of ["from older", "subagent brief", "from current", "other project"]) {
      expect(text).not.toContain(absent);
    }
  });

  it("shows only the last few prompts", () => {
    const db = openDb(":memory:");
    addSession(
      db,
      "s",
      "/p",
      "2026-12-05T00:00:00.000Z",
      Array.from({ length: 9 }, (_, i) => `ask number ${i}`),
    );
    const text = buildBrief(db, { project: "/p" });
    expect(text).toContain("ask number 8");
    expect(text).toContain("ask number 4");
    expect(text).not.toContain("ask number 3");
  });

  it("never exceeds the cap, keeps instructions first and counts what it left out", () => {
    const db = openDb(":memory:");
    for (let i = 0; i < 40; i++) {
      addInstruction(db, { text: `instruction ${i} ${"word ".repeat(80)}`, project: "/p" }, NOW);
    }
    for (let i = 0; i < 30; i++) ask(db, "/p", i + 1, `question ${i} ${"why ".repeat(80)}`);
    addSession(db, "s", "/p", "2026-12-05T00:00:00.000Z", ["last words"]);
    const text = buildBrief(db, { project: "/p" });
    expect(text.length).toBeLessThanOrEqual(BRIEF_LIMIT);
    expect(text.startsWith("## Standing instructions")).toBe(true);
    expect(text).toContain("instruction 0 ");
    expect(text).not.toContain("question 0 ");
    expect(text).toMatch(
      /Left out \(8000 character limit\): \d+ instructions, 30 waiting requests, 1 past prompts\./,
    );
  });

  it("prints the brief from the command", async () => {
    const { context } = projectContext();
    await run(context, "brief");
    expect(context.output).toEqual(["Nothing to brief yet."]);
    await run(context, "remember", "be brief");
    context.output.length = 0;
    await run(context, "brief");
    expect(context.output[0]).toContain("be brief");
  });
});

describe("usage errors", () => {
  it("are thrown for unknown flags", async () => {
    const context = testContext();
    expect(await run(context, "sync", "--nope")).toBe(2);
    expect(await run(context, "brief", "extra")).toBe(2);
    expect(new UsageError("x")).toBeInstanceOf(Error);
  });
});
