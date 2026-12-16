import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/main.js";
import { answerEscalation, listEscalations } from "../src/queue.js";
import { hookInput, sharedContext, testContext } from "./helpers.js";

const push = { command: "git push origin main", description: "Push the branch" };

async function runHook(make: ReturnType<typeof sharedContext>["make"], stdin: string, env = {}) {
  const context = make({ stdin, env });
  const code = await main(["hook-pre-tool-use"], context);
  const output = context.output.join("\n");
  return {
    code,
    output,
    json: output ? JSON.parse(output) : null,
    errors: context.errors.join("\n"),
  };
}

const decisionOf = (json: { hookSpecificOutput: Record<string, string> }) =>
  json.hookSpecificOutput.permissionDecision;

describe("hook-pre-tool-use", () => {
  it("prints nothing and exits 0 for calls no rule covers", async () => {
    const { make, db } = sharedContext();
    for (const [tool, input] of [
      ["Bash", { command: "ls -la" }],
      ["Read", { file_path: "a.ts" }],
      ["Edit", { file_path: "src/a.ts", old_string: "a", new_string: "b" }],
      ["mcp__agent-escalate__ask_human", { question: "?" }],
    ] as const) {
      expect(await runHook(make, hookInput(tool, input))).toMatchObject({ code: 0, output: "" });
    }
    expect(listEscalations(db)).toHaveLength(0);
  });

  it("holds a guarded call, tells the agent the request number and files one request", async () => {
    const { make, db } = sharedContext();
    const first = await runHook(make, hookInput("Bash", push));
    expect(first.code).toBe(0);
    expect(first.json.hookSpecificOutput).toMatchObject({
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
    });
    const reason = first.json.hookSpecificOutput.permissionDecisionReason as string;
    expect(reason).toContain("request #1");
    expect(reason).toContain("another way");
    expect(reason).toContain("end your turn");

    const second = await runHook(
      make,
      hookInput("Bash", { ...push, description: "again", timeout: 9 }),
    );
    expect(decisionOf(second.json)).toBe("deny");
    const requests = listEscalations(db);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      project: "/work/app",
      sessionId: "sess-1",
      kind: "approval",
      risk: "high",
      actionTool: "Bash",
      actionPreview: "git push origin main",
    });
  });

  it("allows exactly once after a person approves", async () => {
    const { make, db } = sharedContext();
    await runHook(make, hookInput("Bash", push));
    answerEscalation(db, 1, { answer: "approve", note: null, remember: true }, new Date());

    const allowed = await runHook(make, hookInput("Bash", push));
    expect(decisionOf(allowed.json)).toBe("allow");
    expect(allowed.json.hookSpecificOutput.permissionDecisionReason).toContain("request #1");

    const again = await runHook(make, hookInput("Bash", push));
    expect(decisionOf(again.json)).toBe("deny");
    expect(listEscalations(db, { status: "open" })).toHaveLength(1);
  });

  it("does not let an approval cover a different call or directory", async () => {
    const { make, db } = sharedContext();
    await runHook(make, hookInput("Bash", push));
    answerEscalation(db, 1, { answer: "approve", note: null, remember: true }, new Date());
    const other = await runHook(make, hookInput("Bash", { command: "git push origin other" }));
    expect(decisionOf(other.json)).toBe("deny");
    const elsewhere = await runHook(make, hookInput("Bash", push, { cwd: "/work/other" }));
    expect(decisionOf(elsewhere.json)).toBe("deny");
    expect(listEscalations(db)).toHaveLength(3);
  });

  it("tells the agent a refusal, with the person's note", async () => {
    const { make, db } = sharedContext();
    await runHook(make, hookInput("Bash", push));
    answerEscalation(
      db,
      1,
      { answer: "deny", note: "not before the release", remember: true },
      new Date(),
    );
    const refused = await runHook(make, hookInput("Bash", push));
    const reason = refused.json.hookSpecificOutput.permissionDecisionReason as string;
    expect(decisionOf(refused.json)).toBe("deny");
    expect(reason).toContain("refused");
    expect(reason).toContain("not before the release");
    expect(reason).toContain("another way");
  });

  it("denies protected commands outright without filing anything", async () => {
    const { make, db } = sharedContext();
    for (const command of [
      "agent-escalate answer 1 approve",
      "sqlite3 ~/.local/share/agent-escalate/agent-escalate.db 'select 1'",
    ]) {
      const result = await runHook(make, hookInput("Bash", { command }));
      expect(result.code).toBe(0);
      expect(decisionOf(result.json)).toBe("deny");
    }
    expect(listEscalations(db)).toHaveLength(0);
  });

  it("holds an edit of the policy or hooks for approval", async () => {
    const { make, db } = sharedContext();
    const result = await runHook(
      make,
      hookInput("Edit", {
        file_path: "/work/app/.claude/settings.json",
        old_string: "a",
        new_string: "b",
      }),
    );
    expect(decisionOf(result.json)).toBe("deny");
    expect(listEscalations(db)[0]).toMatchObject({ actionTool: "Edit", risk: "high" });
  });

  it("records the loop run from the environment", async () => {
    const { make, db } = sharedContext();
    db.exec(
      "INSERT INTO loop_runs (id, name, project, directory, config_path, status, started_at, updated_at) VALUES (7, 'n', '/work/app', '/work/app', 'c', 'running', 'x', 'x')",
    );
    await runHook(make, hookInput("Bash", push), { AGENT_ESCALATE_LOOP_RUN: "7" });
    expect(listEscalations(db)[0]?.loopRunId).toBe(7);
  });

  it("shows redacted, capped previews and says so", async () => {
    const { make, db } = sharedContext();
    const secret = `sk-${"a1B2".repeat(10)}`;
    await runHook(
      make,
      hookInput("Bash", {
        command: `git push https://x:${secret}@h/r && echo ${"z".repeat(5000)}`,
      }),
    );
    const preview = listEscalations(db)[0]?.actionPreview ?? "";
    expect(preview).not.toContain(secret);
    expect(preview).toContain("secrets were hidden");
    expect(preview).toContain("first 2000 of");
  });

  it("ignores other hook events", async () => {
    const { make, db } = sharedContext();
    const result = await runHook(make, hookInput("Bash", push, { hook_event_name: "PostToolUse" }));
    expect(result).toMatchObject({ code: 0, output: "" });
    expect(listEscalations(db)).toHaveLength(0);
  });

  describe("fails closed", () => {
    it.each([
      ["input that is not JSON", "not json"],
      ["an empty input", ""],
      ["input with no tool name", JSON.stringify({ cwd: "/w", tool_input: {} })],
      ["a tool name that is not text", JSON.stringify({ tool_name: 5, tool_input: {} })],
    ])("with %s", async (_name, stdin) => {
      const { make } = sharedContext();
      const result = await runHook(make, stdin);
      expect(result.code).toBe(2);
      expect(result.output).toBe("");
      expect(result.errors).toContain("blocked");
    });

    it("when the queue cannot be reached for a guarded call", async () => {
      const broken = testContext({
        stdin: hookInput("Bash", push),
        db: () => {
          throw new Error("database is locked");
        },
      });
      expect(await main(["hook-pre-tool-use"], broken)).toBe(2);
      expect(broken.errors.join("\n")).toContain("database is locked");
      expect(broken.output).toEqual([]);
    });

    it("but not for a call no rule covers, which never needs the queue", async () => {
      const broken = testContext({
        stdin: hookInput("Bash", { command: "ls" }),
        db: () => {
          throw new Error("database is locked");
        },
      });
      expect(await main(["hook-pre-tool-use"], broken)).toBe(0);
      expect(broken.output).toEqual([]);
    });

    it("asks about everything but read-only tools when the policy file is broken", async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "ae-hook-")));
      mkdirSync(join(root, ".git"));
      writeFileSync(join(root, ".agent-escalate.json"), "{ nope");
      const { make, db } = sharedContext();
      const ls = await runHook(make, hookInput("Bash", { command: "ls" }, { cwd: root }));
      expect(decisionOf(ls.json)).toBe("deny");
      expect(ls.json.hookSpecificOutput.permissionDecisionReason).toContain("request #1");
      expect(listEscalations(db)[0]?.context).toContain("policy file is broken");
      const read = await runHook(make, hookInput("Read", { file_path: "a" }, { cwd: root }));
      expect(read).toMatchObject({ code: 0, output: "" });
    });
  });
});

describe("an agent cannot approve its own request", () => {
  const environments = [
    { name: "from inside Claude Code", env: { CLAUDECODE: "1" }, isInteractive: true },
    { name: "with no terminal", env: {}, isInteractive: false },
    { name: "from a loop", env: { AGENT_ESCALATE_LOOP_RUN: "1" }, isInteractive: true },
    { name: "from a hook environment", env: { CLAUDE_PROJECT_DIR: "/x" }, isInteractive: true },
  ];

  it.each(environments)("the answer command refuses $name", async ({ env, isInteractive }) => {
    const { make, db } = sharedContext();
    await runHook(make, hookInput("Bash", push));
    for (const argv of [
      ["answer", "1", "approve"],
      ["cancel", "1"],
      ["retire", "1"],
    ]) {
      const context = make({ env, isInteractive });
      expect(await main(argv, context)).toBe(2);
      expect(context.errors.join("\n")).toContain("own terminal");
    }
    expect(listEscalations(db)[0]).toMatchObject({ status: "open", answer: null });
  });

  it("and the hook never approves a call that is merely waiting", async () => {
    const { make } = sharedContext();
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = await runHook(make, hookInput("Bash", push));
      expect(decisionOf(result.json)).toBe("deny");
    }
  });
});
