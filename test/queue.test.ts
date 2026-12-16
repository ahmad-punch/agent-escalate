import { beforeEach, describe, expect, it } from "vitest";
import { type Db, openDb } from "../src/db.js";
import {
  type ActionInput,
  APPROVAL_LIFETIME_MS,
  answerEscalation,
  askQuestion,
  cancelEscalation,
  getEscalation,
  listDecisions,
  listEscalations,
  markDelivered,
  type QuestionInput,
  requestAction,
  retireDecision,
  undeliveredAnswers,
} from "../src/queue.js";

const now = new Date("2026-12-16T10:00:00.000Z");
const later = (ms: number) => new Date(now.getTime() + ms);

const question = (overrides: Partial<QuestionInput> = {}): QuestionInput => ({
  project: "/app",
  sessionId: "s1",
  loopRunId: null,
  question: "Which database?",
  options: ["postgres", "sqlite"],
  recommended: "postgres",
  risk: "medium",
  context: null,
  ...overrides,
});

const push = (overrides: Partial<ActionInput> = {}): ActionInput => ({
  project: "/app",
  sessionId: "s1",
  loopRunId: null,
  tool: "Bash",
  hash: "push-main",
  preview: "git push origin main",
  reason: "publishes code",
  risk: "high",
  ...overrides,
});

let db: Db;
beforeEach(() => {
  db = openDb(":memory:");
});

const answer = (id: number, text: string, remember = true, at = now) =>
  answerEscalation(db, id, { answer: text, note: null, remember }, at);

describe("questions", () => {
  it("reuses a remembered answer for the same question, ignoring case and punctuation", () => {
    const first = askQuestion(db, question(), now);
    if (first.status !== "waiting") throw new Error("expected to wait");
    answer(first.escalation.id, "sqlite");
    expect(askQuestion(db, question({ question: "which  DATABASE" }), now)).toMatchObject({
      status: "decided",
      decision: { answer: "sqlite" },
    });
    expect(listEscalations(db)).toHaveLength(1);
  });

  it("does not share answers between projects", () => {
    askQuestion(db, question(), now);
    answer(1, "sqlite");
    expect(askQuestion(db, question({ project: "/other" }), now).status).toBe("waiting");
  });

  it.each([
    ["the new question", "medium", "high"],
    ["the old answer", "high", "medium"],
  ] as const)("asks again when %s is high risk", (_, before, after) => {
    askQuestion(db, question({ risk: before }), now);
    answer(1, "sqlite");
    expect(askQuestion(db, question({ risk: after }), now).status).toBe("waiting");
  });

  it("asks again when the answer was not remembered or was retired", () => {
    askQuestion(db, question(), now);
    answer(1, "sqlite", false);
    expect(askQuestion(db, question(), now).status).toBe("waiting");
    answer(2, "postgres");
    retireDecision(db, listDecisions(db, "/app")[0]?.id as number, now);
    expect(askQuestion(db, question(), now).status).toBe("waiting");
  });

  it("returns the open request instead of filing a duplicate", () => {
    askQuestion(db, question(), now);
    expect(askQuestion(db, question(), now)).toMatchObject({ isNew: false, escalation: { id: 1 } });
  });

  it("replaces the remembered answer when a person changes it", () => {
    askQuestion(db, question({ risk: "high" }), now);
    answer(1, "sqlite");
    askQuestion(db, question({ risk: "high" }), now);
    answer(2, "postgres");
    expect(listDecisions(db, "/app").map((decision) => decision.answer)).toEqual(["postgres"]);
  });
});

describe("approvals", () => {
  it("lets one exact call through once", () => {
    expect(requestAction(db, push(), now)).toMatchObject({ verdict: "wait", isNew: true });
    expect(requestAction(db, push(), now)).toMatchObject({ verdict: "wait", isNew: false });
    answer(1, "approve");
    expect(requestAction(db, push({ hash: "push-force" }), now).verdict).toBe("wait");
    expect(requestAction(db, push(), now).verdict).toBe("allow");
    expect(requestAction(db, push(), now)).toMatchObject({ verdict: "wait", isNew: true });
  });

  it("does not carry an approval to another project", () => {
    requestAction(db, push(), now);
    answer(1, "approve");
    expect(requestAction(db, push({ project: "/other" }), now).verdict).toBe("wait");
  });

  it("lapses when nobody spends it", () => {
    requestAction(db, push(), now);
    answer(1, "approve");
    expect(requestAction(db, push(), later(APPROVAL_LIFETIME_MS)).verdict).toBe("wait");
  });

  it("holds a refusal for that session only", () => {
    requestAction(db, push(), now);
    answer(1, "deny");
    expect(requestAction(db, push(), now).verdict).toBe("deny");
    expect(requestAction(db, push({ sessionId: "s2" }), now).verdict).toBe("wait");
    answer(2, "approve");
    expect(requestAction(db, push(), now).verdict).toBe("allow");
  });

  it("never turns an approval into a remembered decision", () => {
    requestAction(db, push(), now);
    answer(1, "approve", true);
    expect(listDecisions(db, "/app")).toEqual([]);
  });

  it("accepts only approve or deny", () => {
    requestAction(db, push(), now);
    expect(() => answer(1, "yes")).toThrow(/"approve" or "deny"/);
  });
});

describe("answers", () => {
  it("rejects missing, closed and empty requests", () => {
    expect(() => answer(9, "x")).toThrow(/no request #9/);
    askQuestion(db, question(), now);
    expect(() => answer(1, "  ")).toThrow(/empty/);
    expect(cancelEscalation(db, 1, now)).toBe(true);
    expect(cancelEscalation(db, 1, now)).toBe(false);
    expect(() => answer(1, "x")).toThrow(/already cancelled/);
  });

  it("delivers each answer to its loop once, leaving approvals unspent", () => {
    db.exec(`INSERT INTO loop_runs (id, name, project, directory, config_path, status, started_at, updated_at)
             VALUES (7, 'n', '/app', '/app', 'c', 'running', 't', 't')`);
    askQuestion(db, question({ loopRunId: 7 }), now);
    requestAction(db, push({ loopRunId: 7 }), now);
    answer(1, "sqlite");
    answer(2, "approve");
    const delivered = undeliveredAnswers(db, 7);
    expect(delivered.map((item) => item.id)).toEqual([1, 2]);
    for (const item of delivered) markDelivered(db, item.id, now);
    expect(getEscalation(db, 1)?.usedAt).not.toBeNull();
    expect(getEscalation(db, 2)?.usedAt).toBeNull();
    expect(requestAction(db, push({ loopRunId: 7 }), now).verdict).toBe("allow");
  });
});
