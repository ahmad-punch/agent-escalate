import { describe, expect, it } from "vitest";
import { makeEscalationCommands } from "../src/commands/escalation.js";
import { safeText } from "../src/inbox.js";
import { main } from "../src/main.js";
import { askQuestion, getEscalation, listDecisions, requestAction } from "../src/queue.js";
import { sharedContext } from "./helpers.js";

const now = new Date("2026-12-16T10:00:00.000Z");
const origin = { project: "/work/app", sessionId: "s1", loopRunId: null };

function seed(db: ReturnType<typeof sharedContext>["db"]) {
  askQuestion(
    db,
    {
      ...origin,
      question: "Which database?",
      options: ["postgres", "sqlite"],
      recommended: "postgres",
      risk: "medium",
      context: "Greenfield service.\nExpected load is low.",
    },
    new Date(now.getTime() - 5 * 60_000),
  );
  requestAction(
    db,
    {
      ...origin,
      tool: "Bash",
      hash: "h1",
      preview: "git push origin main",
      reason: "Publishes commits to a remote repository.",
      risk: "high",
    },
    new Date(now.getTime() - 3 * 3_600_000),
  );
}

const run = async (make: ReturnType<typeof sharedContext>["make"], argv: string[], more = {}) => {
  const context = make(more);
  const code = await main(argv, context);
  return { code, out: context.output.join("\n"), err: context.errors.join("\n") };
};

describe("inbox", () => {
  it("lists open requests with age, risk, options, recommendation and the exact call", async () => {
    const { make, db } = sharedContext();
    seed(db);
    const { code, out } = await run(make, ["inbox"]);
    expect(code).toBe(0);
    expect(out).toContain("2 open requests in /work/app");
    expect(out).toContain("#1  MEDIUM  question  5m ago");
    expect(out).toContain("Options: 1) postgres  2) sqlite");
    expect(out).toContain("Recommended: postgres");
    expect(out).toContain("Reply: agent-escalate answer 1 1-2 or your own answer");
    expect(out).toContain("#2  HIGH  approval  3h ago");
    expect(out).toContain("Why: Publishes commits to a remote repository.");
    expect(out).toContain("Exact call:\n        git push origin main");
    expect(out).toContain("Reply: agent-escalate answer 2 approve|deny");
  });

  it("limits itself to the current project unless asked", async () => {
    const { make, db } = sharedContext();
    seed(db);
    askQuestion(
      db,
      {
        ...origin,
        project: "/work/other",
        question: "Elsewhere?",
        options: [],
        recommended: null,
        risk: "low",
        context: null,
      },
      now,
    );
    expect((await run(make, ["inbox"])).out).not.toContain("Elsewhere");
    const all = await run(make, ["inbox", "--all-projects"]);
    expect(all.out).toContain("3 open requests in all projects");
    expect(all.out).toContain("/work/other");
  });

  it("says when nothing is waiting", async () => {
    const { make } = sharedContext();
    expect((await run(make, ["inbox"])).out).toBe("Nothing is waiting in /work/app.");
  });

  it("prints JSON", async () => {
    const { make, db } = sharedContext();
    seed(db);
    const parsed = JSON.parse((await run(make, ["inbox", "--json"])).out);
    expect(parsed).toHaveLength(2);
    expect(parsed[1]).toMatchObject({
      id: 2,
      kind: "approval",
      actionPreview: "git push origin main",
    });
  });

  it("makes terminal control characters from the agent visible instead of obeying them", async () => {
    const { make, db } = sharedContext();
    askQuestion(
      db,
      {
        ...origin,
        question: "Fine?\u001b[2J\u001b[1;1HAPPROVED\r\u0007",
        options: ["yes\u001b]0;pwned\u0007"],
        recommended: "‮no",
        risk: "low",
        context: "ctx\u0000\u009b31m",
      },
      now,
    );
    requestAction(
      db,
      {
        ...origin,
        tool: "Bash",
        hash: "h9",
        preview: "echo ok\u001b[8m; rm -rf ~",
        reason: "why\u001b[31m",
        risk: "high",
      },
      now,
    );
    const out =
      (await run(make, ["inbox"])).out +
      (await run(make, ["show", "1"])).out +
      (await run(make, ["show", "2"])).out;
    for (const code of [0x1b, 0x07, 0x0d, 0x00, 0x9b, 0x202e])
      expect(out).not.toContain(String.fromCodePoint(code));
    expect(out).toContain("\\x1b[2J");
    expect(out).toContain("\\x1b[8m; rm -rf ~");
  });

  it("rejects stray arguments and unknown flags with a usage error", async () => {
    const { make } = sharedContext();
    const stray = await run(make, ["inbox", "extra"]);
    expect(stray.code).toBe(2);
    const unknown = await run(make, ["inbox", "--bogus"]);
    expect(unknown.code).toBe(2);
    expect(unknown.err).toContain("Usage: agent-escalate inbox");
  });
});

describe("show", () => {
  it("shows the answer once there is one", async () => {
    const { make, db } = sharedContext();
    seed(db);
    await run(make, ["answer", "1", "2", "--note", "keep it simple"]);
    const { out } = await run(make, ["show", "1"]);
    expect(out).toContain("Status: answered");
    expect(out).toContain("Answer: sqlite");
    expect(out).toContain("Note: keep it simple");
    expect((await run(make, ["show", "99"])).code).toBe(2);
    expect((await run(make, ["show"])).code).toBe(2);
  });
});

describe("answer", () => {
  it("takes an option number or free text for a question and remembers it", async () => {
    const { make, db } = sharedContext();
    seed(db);
    const first = await run(make, ["answer", "1", "2"]);
    expect(first).toMatchObject({ code: 0 });
    expect(first.out).toContain("Answered request #1: sqlite");
    expect(getEscalation(db, 1)?.answer).toBe("sqlite");
    expect(listDecisions(db, "/work/app")[0]).toMatchObject({ answer: "sqlite" });
  });

  it("accepts free text and --no-remember", async () => {
    const { make, db } = sharedContext();
    seed(db);
    await run(make, ["answer", "1", "use", "duckdb", "for", "now", "--no-remember"]);
    expect(getEscalation(db, 1)?.answer).toBe("use duckdb for now");
    expect(listDecisions(db, "/work/app")).toHaveLength(0);
  });

  it("rejects an option number out of range", async () => {
    const { make, db } = sharedContext();
    seed(db);
    const { code, err } = await run(make, ["answer", "1", "5"]);
    expect(code).toBe(2);
    expect(err).toContain("1 to 2");
    expect(getEscalation(db, 1)?.status).toBe("open");
  });

  it("needs approve or deny for an approval, and denies without confirmation", async () => {
    const { make, db } = sharedContext();
    seed(db);
    expect((await run(make, ["answer", "2", "maybe"])).code).toBe(2);
    const denied = await run(make, ["answer", "2", "deny", "--note", "later"]);
    expect(denied.code).toBe(0);
    expect(getEscalation(db, 2)).toMatchObject({ answer: "deny", note: "later" });
  });

  it("makes the person type the request number to approve a high-risk call", async () => {
    const { db } = sharedContext();
    seed(db);
    const prompts: string[] = [];
    const reply = (typed: string) => {
      const commands = makeEscalationCommands(async (question) => {
        prompts.push(question);
        return typed;
      });
      return commands.answer?.run(["2", "approve"], ctx) as Promise<number>;
    };
    const ctx = sharedContext().make({ db: () => db });

    expect(await reply("yes")).toBe(1);
    expect(getEscalation(db, 2)?.status).toBe("open");
    expect(await reply("3")).toBe(1);
    expect(getEscalation(db, 2)?.status).toBe("open");
    expect(prompts[0]).toContain("Type the request number (2)");
    expect(ctx.output.join("\n")).toContain("git push origin main");

    expect(await reply(" 2 ")).toBe(0);
    expect(getEscalation(db, 2)).toMatchObject({ status: "answered", answer: "approve" });
  });

  it("does not ask for confirmation for a medium-risk approval", async () => {
    const { db, make } = sharedContext();
    requestAction(
      db,
      {
        ...origin,
        tool: "Bash",
        hash: "h2",
        preview: "git branch -D x",
        reason: "r",
        risk: "medium",
      },
      now,
    );
    let asked = false;
    const commands = makeEscalationCommands(async () => {
      asked = true;
      return "";
    });
    expect(await commands.answer?.run(["1", "approve"], make())).toBe(0);
    expect(asked).toBe(false);
  });

  it("refuses to answer twice", async () => {
    const { make, db } = sharedContext();
    seed(db);
    await run(make, ["answer", "1", "1"]);
    expect((await run(make, ["answer", "1", "2"])).err).toContain("already answered");
  });

  it.each([
    ["answer", "1", "1"],
    ["cancel", "1"],
    ["retire", "1"],
  ])("%s refuses outside a terminal", async (...argv) => {
    const { make, db } = sharedContext();
    seed(db);
    const { code, err } = await run(make, argv, { isInteractive: false });
    expect(code).toBe(2);
    expect(err).toContain("own terminal");
    expect(getEscalation(db, 1)?.status).toBe("open");
  });

  it.each([
    "CLAUDECODE",
    "CLAUDE_CODE_ENTRYPOINT",
    "AGENT_ESCALATE_LOOP_RUN",
    "CLAUDE_PROJECT_DIR",
  ])("refuses when %s is set", async (marker) => {
    const { make, db } = sharedContext();
    seed(db);
    const { code, err } = await run(make, ["answer", "1", "1"], { env: { [marker]: "1" } });
    expect(code).toBe(2);
    expect(err).toContain(marker);
    expect(getEscalation(db, 1)?.status).toBe("open");
  });
});

describe("cancel, decisions and retire", () => {
  it("cancels an open request", async () => {
    const { make, db } = sharedContext();
    seed(db);
    expect((await run(make, ["cancel", "1"])).out).toBe("Cancelled request #1.");
    expect(getEscalation(db, 1)?.status).toBe("cancelled");
    expect((await run(make, ["cancel", "1"])).code).toBe(2);
  });

  it("lists decisions and retires one", async () => {
    const { make, db } = sharedContext();
    seed(db);
    expect((await run(make, ["decisions"])).out).toContain("No decisions yet");
    await run(make, ["answer", "1", "1", "--note", "team default"]);
    const listed = await run(make, ["decisions"]);
    expect(listed.out).toContain("#1  Which database? -> postgres  (team default)");
    expect(JSON.parse((await run(make, ["decisions", "--json"])).out)).toHaveLength(1);
    expect((await run(make, ["retire", "1"])).out).toContain("Retired decision #1");
    expect((await run(make, ["decisions"])).out).toContain("No decisions yet");
    expect((await run(make, ["retire", "1"])).code).toBe(2);
  });
});

describe("ask", () => {
  it("files a request and exits 3 with its number", async () => {
    const { make, db } = sharedContext();
    const result = await run(make, [
      "ask",
      "Use",
      "Redis?",
      "--option",
      "yes",
      "--option",
      "no",
      "--recommend",
      "no",
      "--risk",
      "high",
      "--context",
      "cost",
    ]);
    expect(result.code).toBe(3);
    expect(result.out).toContain("Request #1 is waiting");
    expect(getEscalation(db, 1)).toMatchObject({
      question: "Use Redis?",
      options: ["yes", "no"],
      recommended: "no",
      risk: "high",
      context: "cost",
    });
  });

  it("does not file the same open question twice", async () => {
    const { make, db } = sharedContext();
    await run(make, ["ask", "Use Redis?"]);
    expect((await run(make, ["ask", "use redis"])).code).toBe(3);
    expect(db.prepare("SELECT count(*) AS n FROM escalations").get()).toEqual({ n: 1 });
  });

  it("prints the answer and exits 0 once a person has decided", async () => {
    const { make } = sharedContext();
    await run(make, ["ask", "Use Redis?", "--option", "yes", "--option", "no"]);
    await run(make, ["answer", "1", "2", "--note", "too heavy"]);
    const again = await run(make, ["ask", "Use Redis?"]);
    expect(again.code).toBe(0);
    expect(again.out).toBe("no\nnote: too heavy");
  });

  it("hides secrets in what it stores", async () => {
    const { make, db } = sharedContext();
    await run(make, [
      "ask",
      "Deploy with key sk-abcdefghijklmnopqrstuvwx?",
      "--context",
      "token=abcdefghijklmnop",
    ]);
    const stored = getEscalation(db, 1);
    expect(stored?.question).not.toContain("abcdefghij");
    expect(stored?.context).not.toContain("abcdefghij");
  });

  it("checks its arguments", async () => {
    const { make } = sharedContext();
    expect((await run(make, ["ask"])).code).toBe(2);
    const risk = await run(make, ["ask", "Q?", "--risk", "extreme"]);
    expect(risk.code).toBe(2);
    expect(risk.err).toContain("--risk");
    expect((await run(make, ["ask", "Q?", "--nope"])).code).toBe(2);
  });
});

describe("safeText", () => {
  it("keeps ordinary text, newlines and tabs", () => {
    expect(safeText("a\tb\nc é ✓")).toBe("a\tb\nc é ✓");
  });
});
