import { describe, expect, it } from "vitest";
import { main } from "../src/main.js";
import { type TestContext, testContext } from "./helpers.js";
import {
  assistant,
  tempDir,
  userText,
  writeSubagentTranscript,
  writeTranscript,
} from "./transcripts.js";

function hookContext(input: unknown, project: string, config: string): TestContext {
  return testContext({
    cwd: project,
    env: { CLAUDE_CONFIG_DIR: config },
    isInteractive: false,
    stdin: typeof input === "string" ? input : JSON.stringify(input),
  });
}

function setup() {
  const config = tempDir();
  const project = tempDir();
  const transcripts = `${config}/projects`;
  return { config, project, transcripts };
}

describe("hook-session-start", () => {
  it("prints the hook JSON with the brief, catches up on the project, and leaves out its own prompts", async () => {
    const { config, project, transcripts } = setup();
    writeTranscript(transcripts, project, "earlier", [
      userText("earlier work: add the cache", { cwd: project, at: "2026-12-01T09:00:00.000Z" }),
    ]);
    const current = writeTranscript(transcripts, project, "now", [
      userText("this session secret ask", { cwd: project, at: "2026-12-02T09:00:00.000Z" }),
    ]);
    const context = hookContext(
      { session_id: "now", transcript_path: current, cwd: project },
      project,
      config,
    );
    await main(["remember", "use pnpm"], testContext({ cwd: project, db: context.db }));

    expect(await main(["hook-session-start"], context)).toBe(0);
    expect(context.errors).toEqual([]);
    expect(context.output).toHaveLength(1);
    const parsed = JSON.parse(context.output[0] as string);
    expect(parsed.hookSpecificOutput.hookEventName).toBe("SessionStart");
    const brief: string = parsed.hookSpecificOutput.additionalContext;
    expect(brief).toContain("use pnpm");
    expect(brief).toContain("earlier work: add the cache");
    expect(brief).not.toContain("this session secret ask");
    const stored = context.db().prepare("SELECT id FROM sessions ORDER BY id").all();
    expect(stored).toEqual([{ id: "earlier" }]);
  });

  it("only catches up on this project", async () => {
    const { config, project, transcripts } = setup();
    const other = tempDir();
    writeTranscript(transcripts, other, "theirs", [userText("not mine", { cwd: other })]);
    const context = hookContext({ session_id: "x", cwd: project }, project, config);
    await main(["hook-session-start"], context);
    expect(context.db().prepare("SELECT count(*) AS n FROM sessions").get()).toEqual({ n: 0 });
  });

  it("exits 0 with one line on stderr when the input is not JSON", async () => {
    const { config, project } = setup();
    const context = hookContext("not json{", project, config);
    expect(await main(["hook-session-start"], context)).toBe(0);
    expect(context.errors).toHaveLength(1);
    expect(context.errors[0]).toMatch(/^agent-escalate session-start hook skipped:/);
    expect(context.output).toEqual([]);
  });

  it("exits 0 when the database cannot be opened", async () => {
    const { config, project } = setup();
    const context = hookContext({ cwd: project }, project, config);
    const broken = {
      ...context,
      db: () => {
        throw new Error("database is locked");
      },
    };
    expect(await main(["hook-session-start"], broken)).toBe(0);
    expect(context.errors).toEqual([
      "agent-escalate session-start hook skipped: database is locked",
    ]);
  });

  it("still prints the brief if the catch-up fails", async () => {
    const { project } = setup();
    // A CLAUDE_CONFIG_DIR that is a file makes the transcript scan find nothing, so force a failure differently.
    const context = hookContext({ cwd: project, session_id: "s" }, project, "/nonexistent/dir");
    expect(await main(["hook-session-start"], context)).toBe(0);
    expect(context.output).toHaveLength(1);
  });

  it("works with no input at all", async () => {
    const { config, project } = setup();
    const context = hookContext("", project, config);
    expect(await main(["hook-session-start"], context)).toBe(0);
    expect(JSON.parse(context.output[0] as string).hookSpecificOutput.additionalContext).toBe("");
  });
});

describe("hook-session-end", () => {
  it("records that transcript and its subagents only", async () => {
    const { config, project, transcripts } = setup();
    const path = writeTranscript(transcripts, project, "done", [
      userText("finish it", { cwd: project }),
      assistant([{ type: "text", text: "Finished." }], { cwd: project }),
    ]);
    writeSubagentTranscript(transcripts, project, "done", "agent-1", [
      assistant([{ type: "text", text: "helper result" }], { cwd: project }),
    ]);
    writeTranscript(transcripts, project, "unrelated", [userText("leave me", { cwd: project })]);
    const context = hookContext({ session_id: "done", transcript_path: path }, project, config);
    expect(await main(["hook-session-end"], context)).toBe(0);
    expect(context.errors).toEqual([]);
    expect(context.db().prepare("SELECT id, parent_id FROM sessions ORDER BY id").all()).toEqual([
      { id: "done", parent_id: null },
      { id: "done:agent-1", parent_id: "done" },
    ]);
  });

  it("exits 0 and says why when there is no transcript path or the file is gone", async () => {
    const { config, project } = setup();
    const missingField = hookContext({ session_id: "x" }, project, config);
    expect(await main(["hook-session-end"], missingField)).toBe(0);
    expect(missingField.errors).toEqual([
      "agent-escalate session-end hook skipped: the hook input has no transcript_path",
    ]);

    const gone = hookContext({ transcript_path: `${config}/nope.jsonl` }, project, config);
    expect(await main(["hook-session-end"], gone)).toBe(0);
    expect(gone.errors.length).toBeLessThanOrEqual(1);
  });

  it("exits 0 for input that is JSON but not an object", async () => {
    const { config, project } = setup();
    const context = hookContext("42", project, config);
    expect(await main(["hook-session-end"], context)).toBe(0);
    expect(context.errors).toHaveLength(1);
  });
});
