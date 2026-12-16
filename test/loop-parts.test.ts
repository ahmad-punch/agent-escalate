import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fillArgv, loadLoopConfig } from "../src/loop/config.js";
import { hasGuardHook } from "../src/loop/guard.js";
import { acquireLock, lockHolder } from "../src/loop/lock.js";
import { resumeMessage } from "../src/loop/message.js";
import { main } from "../src/main.js";
import { notify } from "../src/notify.js";
import type { Escalation } from "../src/types.js";
import { loopHarness, waitFor } from "./loop-harness.js";

const temp = () => realpathSync(mkdtempSync(join(tmpdir(), "ae-parts-")));
const hookSettings = (command: string) => ({
  hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command }] }] },
});

describe("loop config", () => {
  const load = (json: unknown) => {
    const path = join(temp(), "loop.json");
    writeFileSync(path, JSON.stringify(json));
    return loadLoopConfig(path);
  };
  const base = { name: "n", prompt: "p", maxIterations: 3, maxMinutes: 10 };

  it("fills defaults", () => {
    expect(load(base)).toMatchObject({
      until: null,
      maxWaitMinutes: 720,
      iterationTimeoutMinutes: 30,
      customAgent: false,
      agent: ["claude", "-p", "{prompt}", "--session-id", "{session}"],
      resume: ["claude", "-p", "{prompt}", "--resume", "{session}"],
    });
  });

  it("still requires the guard when claude is given extra arguments", () => {
    const agent = ["claude", "-p", "{prompt}", "--session-id", "{session}", "--model", "opus"];
    const resume = ["claude", "-p", "{prompt}", "--resume", "{session}", "--model", "opus"];
    expect(load({ ...base, agent, resume })).toMatchObject({ agent, resume, customAgent: false });
    const other = (list: string[]) => ["my-agent", ...list.slice(1)];
    expect(load({ ...base, agent: other(agent), resume: other(resume) }).customAgent).toBe(true);
  });

  it("fills placeholders without a shell and without re-reading the prompt", () => {
    expect(
      fillArgv(["x", "{prompt}", "--s={session}"], { prompt: "{session} $(a)", session: "S" }),
    ).toEqual(["x", "{session} $(a)", "--s=S"]);
  });

  it.each([
    [
      { ...base, maxIterations: undefined },
      "maxIterations",
      "required so a loop cannot run forever",
    ],
    [{ ...base, maxMinutes: undefined }, "maxMinutes", "required so a loop cannot run forever"],
    [{ ...base, maxMinutes: -1 }, "maxMinutes", "Fix"],
    [{ ...base, maxIterations: 1.5 }, "maxIterations", "whole number"],
    [{ ...base, bogus: 1 }, "Unrecognized key", "allowed keys are name"],
    [
      { ...base, agent: ["a", "{prompt}"], resume: ["a", "{prompt}", "{session}"] },
      "agent",
      "{session}",
    ],
    [
      { ...base, agent: ["a", "{prompt}", "{session}"] },
      "resume",
      "is required when `agent` is set",
    ],
  ])("explains a bad config: %#", (json, key, hint) => {
    expect(() => load(json)).toThrow(key);
    expect(() => load(json)).toThrow(hint);
  });

  it("explains a missing file", () => {
    expect(() => loadLoopConfig("/no/such.json")).toThrow(/does not exist/);
  });
});

describe("guard hook detection", () => {
  it("finds the hook in project, local and user settings", () => {
    const project = temp();
    const home = temp();
    const env = { HOME: home };
    expect(hasGuardHook(project, env)).toBe(false);
    mkdirSync(join(project, ".claude"));
    writeFileSync(
      join(project, ".claude", "settings.json"),
      JSON.stringify(hookSettings("agent-escalate hook-pre-tool-use")),
    );
    expect(hasGuardHook(project, env)).toBe(true);
    const local = temp();
    mkdirSync(join(local, ".claude"));
    writeFileSync(
      join(local, ".claude", "settings.local.json"),
      JSON.stringify(hookSettings("/x/agent-escalate hook-pre-tool-use")),
    );
    expect(hasGuardHook(local, env)).toBe(true);
    const user = temp();
    mkdirSync(join(home, ".claude"));
    writeFileSync(
      join(home, ".claude", "settings.json"),
      JSON.stringify(hookSettings("node cli.js hook-pre-tool-use")),
    );
    expect(hasGuardHook(user, env)).toBe(true);
  });

  it("is not fooled by other hooks, other events, disabled hooks or bad files", () => {
    const project = temp();
    mkdirSync(join(project, ".claude"));
    const file = join(project, ".claude", "settings.json");
    const check = (value: unknown) => {
      writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
      return hasGuardHook(project, { HOME: temp() });
    };
    expect(check(hookSettings("echo hi"))).toBe(false);
    expect(
      check({ hooks: { PostToolUse: hookSettings("hook-pre-tool-use").hooks.PreToolUse } }),
    ).toBe(false);
    expect(check({ ...hookSettings("hook-pre-tool-use"), disableAllHooks: true })).toBe(false);
    expect(check("{ nope")).toBe(false);
    expect(check([])).toBe(false);
    expect(check({ hooks: { PreToolUse: "x" } })).toBe(false);
  });

  it("makes `loop start` refuse without it, warn with --no-guard or a custom agent, and stay quiet with it", async () => {
    const h = loopHarness();
    const defaultAgent = join(h.root, "default.json");
    writeFileSync(
      defaultAgent,
      JSON.stringify({ name: "n", prompt: "p", maxIterations: 1, maxMinutes: 1 }),
    );
    const refused = h.context();
    expect(await main(["loop", "start", defaultAgent], refused)).toBe(2);
    expect(refused.errors.join("\n")).toContain("agent-escalate install");
    expect(h.db.prepare("SELECT count(*) AS n FROM loop_runs").get()).toEqual({ n: 0 });

    const custom = h.context();
    expect(await main(["loop", "start", h.writeConfig("ok")], custom)).toBe(0);
    expect(custom.errors.join("\n")).toContain("warning: the approval hook is not installed");

    mkdirSync(join(h.project, ".claude"));
    writeFileSync(
      join(h.project, ".claude", "settings.local.json"),
      JSON.stringify(hookSettings("agent-escalate hook-pre-tool-use")),
    );
    const guarded = h.context();
    expect(await main(["loop", "start", h.writeConfig("ok", {}, "g.json")], guarded)).toBe(0);
    expect(guarded.errors).toEqual([]);
  });
});

describe("run lock", () => {
  it("excludes a second holder, and releases", () => {
    const dir = temp();
    const lock = acquireLock(dir, 5);
    expect(lockHolder(dir, 5)).toBe(process.pid);
    expect(() => acquireLock(dir, 5)).toThrow(/already being driven by process/);
    expect(() => acquireLock(dir, 6)).not.toThrow();
    lock.release();
    expect(lockHolder(dir, 5)).toBeNull();
    expect(() => acquireLock(dir, 5)).not.toThrow();
  });

  it("takes over from a dead process and from one that stopped checking in", () => {
    const dir = temp();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "run-1.lock"), JSON.stringify({ pid: 2 ** 22 + 12345 }));
    expect(lockHolder(dir, 1)).toBeNull();
    expect(() => acquireLock(dir, 1)).not.toThrow();

    const stale = join(dir, "run-2.lock");
    writeFileSync(stale, JSON.stringify({ pid: process.pid }));
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(stale, old, old);
    expect(lockHolder(dir, 2)).toBeNull();
    expect(() => acquireLock(dir, 2)).not.toThrow();
  });
});

describe("resume message", () => {
  const base: Escalation = {
    id: 1,
    project: "/p",
    sessionId: null,
    loopRunId: 1,
    kind: "approval",
    question: "Allow Bash?",
    options: [],
    recommended: null,
    risk: "high",
    context: null,
    actionTool: "Bash",
    actionHash: "h",
    actionPreview: "git push",
    status: "answered",
    answer: "approve",
    note: null,
    createdAt: "",
    answeredAt: "",
    usedAt: null,
  };

  it("lists approvals, refusals and answers, and neutralises control characters", () => {
    const message = resumeMessage([
      base,
      { ...base, id: 2, answer: "deny", note: "no\u001b[2J" },
      { ...base, id: 3, kind: "question", question: "Which?", answer: "sqlite", note: null },
    ]);
    expect(message).toContain("Request #1 was APPROVED: git push");
    expect(message).toContain("Request #2 was REFUSED: git push");
    expect(message).toContain("no\\x1b[2J");
    expect(message).toContain("Request #3 (Which?) was answered: sqlite");
    expect(message).not.toContain("\u001b");
  });
});

describe("notify", () => {
  const item = { id: 4, risk: "high", question: "Push?\u001b[2J" } as Escalation;

  it("rings the bell and prints a safe line by default", async () => {
    const written: string[] = [];
    await notify(null, item, { env: {}, cwd: temp(), write: (text) => written.push(text) });
    expect(written.join("")).toBe(
      "\u0007agent-escalate: request #4 (high) needs a person: Push?\\x1b[2J\n",
    );
  });

  it("runs a configured command without a shell, with the request in its environment", async () => {
    const dir = temp();
    const out = join(dir, "out.json");
    const script = join(dir, "n.mjs");
    writeFileSync(
      script,
      `import {writeFileSync} from "node:fs"; writeFileSync(${JSON.stringify(out)}, JSON.stringify({a: process.argv.slice(2), id: process.env.AGENT_ESCALATE_ID, q: process.env.AGENT_ESCALATE_QUESTION, r: process.env.AGENT_ESCALATE_RISK}));`,
    );
    await notify([process.execPath, script, "$(touch pwned)", "; touch pwned2"], item, {
      env: { PATH: process.env.PATH },
      cwd: dir,
      write: () => undefined,
    });
    const seen = JSON.parse(readFileSync(out, "utf8"));
    expect(seen).toEqual({
      a: ["$(touch pwned)", "; touch pwned2"],
      id: "4",
      q: "Push?\\x1b[2J",
      r: "high",
    });
  });

  it("never throws when the notifier is missing or fails", async () => {
    const options = { env: {}, cwd: temp(), write: () => undefined };
    await expect(notify(["/no/such/notifier"], item, options)).resolves.toBeUndefined();
    await expect(
      notify([process.execPath, "-e", "process.exit(3)"], item, options),
    ).resolves.toBeUndefined();
  });

  it("does not break a loop when the configured notifier fails", async () => {
    const h = loopHarness();
    writeFileSync(
      join(h.project, ".agent-escalate.json"),
      JSON.stringify({ notify: ["/no/such/notifier"] }),
    );
    mkdirSync(join(h.project, ".git"));
    const loop = main(
      ["loop", "start", h.writeConfig("push", { until: "test -f pushed.txt" })],
      h.context(),
    );
    await waitFor(() => h.db.prepare("SELECT id FROM escalations WHERE status = 'open'").get());
    await h.answer(1, "approve");
    expect(await loop).toBe(0);
  });
});
