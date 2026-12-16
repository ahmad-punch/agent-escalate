import { randomUUID } from "node:crypto";
import type { Db } from "../db.js";
import { listEscalations, markDelivered, undeliveredAnswers } from "../queue.js";
import type { Escalation, LoopRun } from "../types.js";
import { type AgentResult, runAgent } from "./agent.js";
import { fillArgv, type LoopConfig } from "./config.js";
import { continueMessage, resumeMessage } from "./message.js";
import { finishRun, getRun, updateRun } from "./store.js";

export const MAX_CONSECUTIVE_FAILURES = 3;
const MINUTE_MS = 60_000;

export interface DriverOptions {
  db: Db;
  runId: number;
  config: LoopConfig;
  /** The environment the agent inherits. The run number is added. */
  env: NodeJS.ProcessEnv;
  now: () => Date;
  log: (line: string) => void;
  notify: (item: Escalation) => Promise<void>;
  /** Aborted on SIGINT or SIGTERM. */
  signal: AbortSignal;
}

export interface Outcome {
  status: "done" | "failed" | "stopped";
  reason: string;
}

interface Invocation extends AgentResult {
  budgetCut: boolean;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * Runs a loop until it is done, out of budget, or stopped. Each iteration starts the agent
 * in a fresh session; when it files requests the run waits for a person, then resumes
 * that same session with the answers. Time spent waiting is not charged to maxMinutes.
 */
export function drive(options: DriverOptions): Promise<Outcome> {
  return new Driver(options).drive();
}

class Driver {
  private activeMs = 0;
  private failures = 0;
  private lastAgentOk = true;
  private readonly notified = new Set<number>();

  constructor(private readonly o: DriverOptions) {}

  private get run(): LoopRun {
    return getRun(this.o.db, this.o.runId) as LoopRun;
  }

  async drive(): Promise<Outcome> {
    const resumed = this.run.sessionId !== null && this.run.iteration > 0;
    updateRun(this.o.db, this.o.runId, { status: "running", stopReason: null });
    let continuing = resumed;
    for (;;) {
      const outcome = await this.iteration(continuing);
      if (outcome) return outcome;
      continuing = false;
      const verdict = await this.checkDone();
      if (verdict) return verdict;
    }
  }

  private async iteration(continuing: boolean): Promise<Outcome | null> {
    if (this.stopRequested()) return this.stopped();
    this.lastAgentOk = true;
    if (!continuing) {
      const limit = this.limitReached();
      if (limit) return limit;
      const iteration = this.run.iteration + 1;
      const session = randomUUID();
      updateRun(this.o.db, this.o.runId, {
        status: "running",
        iteration,
        sessionId: session,
        touch: this.o.now(),
      });
      this.o.log(
        `Iteration ${iteration} of ${this.o.config.maxIterations}: starting the agent (session ${session}).`,
      );
      const result = await this.invoke(this.o.config.agent, this.o.config.prompt, session);
      const early = this.afterAgent(result);
      if (early) return early;
    } else {
      this.o.log(`Continuing iteration ${this.run.iteration} (session ${this.run.sessionId}).`);
    }
    return this.settle(continuing);
  }

  /** Waits for answers and resumes the agent with them until nothing is outstanding. */
  private async settle(interrupted: boolean): Promise<Outcome | null> {
    let needsNudge = interrupted;
    for (;;) {
      const waited = await this.waitForPeople();
      if (waited) return waited;
      const answers = this.pendingAnswers();
      if (answers.length === 0 && !needsNudge) return null;
      needsNudge = false;
      const message = answers.length > 0 ? resumeMessage(answers) : continueMessage();
      const startedAt = this.o.now();
      this.o.log(
        answers.length > 0
          ? `Resuming the agent with ${answers.length} answer${answers.length === 1 ? "" : "s"}.`
          : "Resuming the interrupted agent.",
      );
      const result = await this.invoke(this.o.config.resume, message, this.run.sessionId as string);
      const early = this.afterAgent(result);
      if (early) return early;
      if (this.lastAgentOk) {
        for (const item of answers) markDelivered(this.o.db, item.id, startedAt);
        updateRun(this.o.db, this.o.runId, { touch: startedAt });
      }
    }
  }

  private open(): Escalation[] {
    return listEscalations(this.o.db, { status: "open", loopRunId: this.o.runId });
  }

  /** Approvals stay unspent after they are delivered, so only answers since the last delivery count. */
  private pendingAnswers(): Escalation[] {
    const since = Date.parse(this.run.updatedAt);
    return undeliveredAnswers(this.o.db, this.o.runId).filter(
      (item) => item.kind !== "approval" || Date.parse(item.answeredAt as string) >= since,
    );
  }

  private async waitForPeople(): Promise<Outcome | null> {
    let open = this.open();
    if (open.length === 0) return null;
    updateRun(this.o.db, this.o.runId, { status: "waiting" });
    this.o.log(
      `Waiting for a person: ${open.map((item) => `#${item.id}`).join(", ")}. Answer with \`agent-escalate answer <id> ...\`; the run continues by itself.`,
    );
    const began = Date.now();
    const limit = this.o.config.maxWaitMinutes * MINUTE_MS;
    for (;;) {
      for (const item of open.filter((entry) => !this.notified.has(entry.id))) {
        this.notified.add(item.id);
        await this.o.notify(item);
      }
      if (this.stopRequested()) return this.stopped();
      if (open.length === 0) break;
      if (Date.now() - began > limit) {
        return this.stop(`Waited longer than maxWaitMinutes (${this.o.config.maxWaitMinutes}).`);
      }
      await sleep(this.o.config.pollSeconds * 1000, this.o.signal);
      open = this.open();
    }
    updateRun(this.o.db, this.o.runId, { status: "running" });
    return null;
  }

  private async invoke(template: string[], prompt: string, session: string): Promise<Invocation> {
    const budget = this.o.config.maxMinutes * MINUTE_MS - this.activeMs;
    const cap = this.o.config.iterationTimeoutMinutes * MINUTE_MS;
    if (budget <= 0) {
      return {
        code: null,
        output: "",
        timedOut: true,
        stopped: false,
        startError: null,
        budgetCut: true,
      };
    }
    const started = Date.now();
    const result = await runAgent({
      argv: fillArgv(template, { prompt, session }),
      cwd: this.run.directory,
      env: { ...this.o.env, AGENT_ESCALATE_LOOP_RUN: String(this.o.runId) },
      timeoutMs: Math.min(cap, budget),
      pollMs: this.o.config.pollSeconds * 1000,
      shouldStop: () => this.run.status === "stopped",
      signal: this.o.signal,
    });
    this.activeMs += Date.now() - started;
    this.report(result);
    return { ...result, budgetCut: budget < cap };
  }

  private report(result: AgentResult): void {
    if (result.code === 0) return;
    const tail = result.output.trim().split("\n").slice(-12).join("\n    ");
    const why = result.startError
      ? `could not start: ${result.startError}`
      : result.timedOut
        ? "timed out"
        : `exited with ${result.code}`;
    this.o.log(`The agent ${why}.${tail ? `\n    ${tail}` : ""}`);
  }

  /** Counts failures and ends the run on a stop, an exhausted budget, or repeated failure. */
  private afterAgent(result: Invocation): Outcome | null {
    if (result.stopped || this.stopRequested()) return this.stopped();
    if (result.timedOut && result.budgetCut)
      return this.fail(`Reached maxMinutes (${this.o.config.maxMinutes}) of agent time.`);
    this.lastAgentOk = result.code === 0 && !result.timedOut && result.startError === null;
    if (this.lastAgentOk) {
      this.failures = 0;
      return null;
    }
    this.failures++;
    if (this.failures >= MAX_CONSECUTIVE_FAILURES) {
      return this.fail(`The agent failed ${MAX_CONSECUTIVE_FAILURES} times in a row.`);
    }
    return null;
  }

  private limitReached(): Outcome | null {
    const { maxIterations, maxMinutes } = this.o.config;
    if (this.run.iteration >= maxIterations)
      return this.fail(`Reached maxIterations (${maxIterations}) without finishing.`);
    if (this.activeMs >= maxMinutes * MINUTE_MS)
      return this.fail(`Reached maxMinutes (${maxMinutes}) of agent time.`);
    return null;
  }

  private async checkDone(): Promise<Outcome | null> {
    if (!this.lastAgentOk) return null;
    const { until } = this.o.config;
    if (until === null) return this.finish("done", "The agent finished.");
    const budget = this.o.config.maxMinutes * MINUTE_MS - this.activeMs;
    const started = Date.now();
    const result = await runAgent({
      argv: ["sh", "-c", until],
      cwd: this.run.directory,
      env: { ...this.o.env, AGENT_ESCALATE_LOOP_RUN: String(this.o.runId) },
      timeoutMs: Math.max(1, Math.min(this.o.config.iterationTimeoutMinutes * MINUTE_MS, budget)),
      pollMs: this.o.config.pollSeconds * 1000,
      shouldStop: () => this.run.status === "stopped",
      signal: this.o.signal,
    });
    this.activeMs += Date.now() - started;
    if (result.stopped || this.stopRequested()) return this.stopped();
    if (result.code === 0) return this.finish("done", "The `until` command passed.");
    this.o.log(`The \`until\` command has not passed yet (exit ${result.code ?? "none"}).`);
    return null;
  }

  private stopRequested(): boolean {
    return this.o.signal.aborted || this.run.status === "stopped";
  }

  private stopped(): Outcome {
    return this.stop(this.o.signal.aborted ? "Interrupted by a signal." : "Stopped by a person.");
  }

  private stop(reason: string): Outcome {
    finishRun(this.o.db, this.o.runId, "stopped", reason);
    return { status: "stopped", reason: this.run.stopReason ?? reason };
  }

  private fail(reason: string): Outcome {
    return this.finish("failed", reason);
  }

  private finish(status: "done" | "failed", reason: string): Outcome {
    finishRun(this.o.db, this.o.runId, status, reason);
    return { status, reason };
  }
}
