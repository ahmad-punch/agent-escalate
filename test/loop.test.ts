import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getRun, listRuns } from "../src/loop/store.js";
import { main } from "../src/main.js";
import { getEscalation, listEscalations } from "../src/queue.js";
import { isAlive, killQuietly, loopHarness, waitFor } from "./loop-harness.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const undo of cleanup.splice(0)) undo();
});

const openRequests = (h: ReturnType<typeof loopHarness>) =>
  listEscalations(h.db, { status: "open" });

describe("a loop that files a request, waits, resumes the same session and finishes", () => {
  it("runs end to end with a person approving a guarded call", async () => {
    const h = loopHarness();
    const config = h.writeConfig("push", { until: "test -f pushed.txt" });
    const context = h.context();
    const loop = main(["loop", "start", config], context);

    const request = await waitFor(() => openRequests(h)[0]);
    expect(request).toMatchObject({
      kind: "approval",
      actionPreview: "git push origin main",
      loopRunId: 1,
    });
    await waitFor(() => getRun(h.db, 1)?.status === "waiting");
    expect(h.lines("runs.log")).toHaveLength(1);
    const session = getRun(h.db, 1)?.sessionId as string;
    expect(session).toMatch(/^[0-9a-f-]{36}$/);

    await h.answer(request.id, "approve", "go ahead");
    expect(await loop).toBe(0);

    const runs = h.lines("runs.log");
    expect(runs).toHaveLength(2);
    expect(runs[0]).toBe(`fresh ${session} loop=1 argc=7`);
    expect(runs[1]).toBe(`resume ${session} loop=1 argc=7`);
    expect(h.lines("verdicts.log")).toEqual(["fresh deny", "resume allow"]);
    expect(h.read("prompt-fresh.txt")).toBe("do the work");
    const resumeMessage = h.read("prompt-resume.txt");
    expect(resumeMessage).toContain(`Request #${request.id} was APPROVED: git push origin main`);
    expect(resumeMessage).toContain("Retry that exact same call");
    expect(resumeMessage).toContain("go ahead");
    expect(h.read("pushed.txt")).toBe("pushed\n");
    expect(getEscalation(h.db, request.id)?.usedAt).not.toBeNull();
    expect(getRun(h.db, 1)).toMatchObject({ status: "done", iteration: 1 });
    const text = context.output.join("\n");
    expect(text).toContain("Waiting for a person: #1");
    expect(text).toContain("Run 1 is done");
    expect(text).toContain("\u0007agent-escalate: request #1 (high) needs a person");
  });

  it("runs the agent with the run number, a closed stdin and no shell", async () => {
    const h = loopHarness();
    const nasty = 'it\'s "quoted" $(touch pwned) `touch pwned2` ; touch pwned3';
    const config = h.writeConfig("ok", { prompt: nasty });
    expect(await main(["loop", "start", config], h.context())).toBe(0);
    expect(h.read("prompt-fresh.txt")).toBe(nasty);
    expect(h.lines("stdin.log")).toEqual(['""']);
    expect(h.lines("runs.log")[0]).toMatch(/loop=1 /);
    for (const file of ["pwned", "pwned2", "pwned3"])
      expect(existsSync(join(h.project, file))).toBe(false);
  });

  it("hands a person's answer to a question back into the same session", async () => {
    const h = loopHarness();
    const config = h.writeConfig("ask", { until: "test -f chosen.txt" });
    const loop = main(["loop", "start", config], h.context());
    const request = await waitFor(() => openRequests(h)[0]);
    expect(request).toMatchObject({
      kind: "question",
      question: "Which database?",
      options: ["postgres", "sqlite"],
    });
    await h.answer(request.id, "2");
    expect(await loop).toBe(0);
    expect(h.read("chosen.txt").trim()).toBe("sqlite");
    expect(h.read("prompt-resume.txt")).toContain("Which database?");
    expect(h.lines("verdicts.log")).toEqual(["ask exit 3"]);
  });

  it("tells the agent about a refusal, with the note, and does not let the call through", async () => {
    const h = loopHarness();
    const config = h.writeConfig("refuse", { until: "test -f refused.txt" });
    const loop = main(["loop", "start", config], h.context());
    const request = await waitFor(() => openRequests(h)[0]);
    await h.answer(request.id, "deny", "not before the release");
    expect(await loop).toBe(0);
    const message = h.read("refused.txt");
    expect(message).toContain("REFUSED: git push origin main");
    expect(message).toContain("do not look for another way");
    expect(message).toContain("not before the release");
    expect(existsSync(join(h.project, "pushed.txt"))).toBe(false);
  });

  it("does not charge waiting time to maxMinutes", async () => {
    const h = loopHarness();
    const config = h.writeConfig("push", { until: "test -f pushed.txt", maxMinutes: 0.05 });
    const loop = main(["loop", "start", config], h.context());
    const request = await waitFor(() => openRequests(h)[0]);
    await new Promise((resolve) => setTimeout(resolve, 4_000));
    await h.answer(request.id, "approve");
    expect(await loop).toBe(0);
    expect(getRun(h.db, 1)?.status).toBe("done");
  }, 30_000);
});

describe("limits and failures", () => {
  it("stops after maxIterations when `until` never passes", async () => {
    const h = loopHarness();
    const config = h.writeConfig("ok", { until: "false", maxIterations: 2 });
    const context = h.context();
    expect(await main(["loop", "start", config], context)).toBe(1);
    expect(h.lines("runs.log")).toHaveLength(2);
    expect(getRun(h.db, 1)).toMatchObject({ status: "failed", iteration: 2 });
    expect(getRun(h.db, 1)?.stopReason).toContain("maxIterations (2)");
    expect(context.errors.join("\n")).toContain("failed");
  });

  it("runs a fresh session each iteration until `until` passes", async () => {
    const h = loopHarness();
    const config = h.writeConfig("ok", {
      until: "test $(wc -l < runs.log) -ge 3",
      maxIterations: 6,
    });
    expect(await main(["loop", "start", config], h.context())).toBe(0);
    const sessions = h.lines("runs.log").map((line) => line.split(" ")[1]);
    expect(sessions).toHaveLength(3);
    expect(new Set(sessions).size).toBe(3);
    expect(getRun(h.db, 1)?.iteration).toBe(3);
  });

  it("finishes after one iteration when there is no `until`", async () => {
    const h = loopHarness();
    expect(await main(["loop", "start", h.writeConfig("ok")], h.context())).toBe(0);
    expect(h.lines("runs.log")).toHaveLength(1);
  });

  it("gives up after three agent failures in a row", async () => {
    const h = loopHarness();
    const config = h.writeConfig("crash", { until: "true", maxIterations: 10 });
    const context = h.context();
    expect(await main(["loop", "start", config], context)).toBe(1);
    expect(h.lines("runs.log")).toHaveLength(3);
    expect(getRun(h.db, 1)?.stopReason).toContain("failed 3 times in a row");
    expect(context.output.join("\n")).toContain("boom: the agent crashed");
  });

  it("reports an agent that cannot start", async () => {
    const h = loopHarness();
    const config = h.writeConfig("ok", {
      agent: ["/no/such/agent", "{prompt}", "{session}"],
      resume: ["/no/such/agent", "{prompt}", "{session}"],
    });
    const context = h.context();
    expect(await main(["loop", "start", config], context)).toBe(1);
    expect(context.output.join("\n")).toContain("could not start");
  });

  it("stops and cleans up an agent that outlives iterationTimeoutMinutes", async () => {
    const h = loopHarness();
    const config = h.writeConfig("slow", { iterationTimeoutMinutes: 0.03, maxIterations: 1 });
    const context = h.context();
    expect(await main(["loop", "start", config], context)).toBe(1);
    expect(context.output.join("\n")).toContain("timed out");
    const grandchild = Number(h.read("grandchild.pid"));
    await waitFor(() => !isAlive(grandchild));
  });

  it("stops when the agent minutes are used up", async () => {
    const h = loopHarness();
    const config = h.writeConfig("slow", { maxMinutes: 0.03 });
    expect(await main(["loop", "start", config], h.context())).toBe(1);
    expect(getRun(h.db, 1)?.stopReason).toContain("maxMinutes");
    await waitFor(() => !isAlive(Number(h.read("grandchild.pid"))));
  });

  it("stops waiting after maxWaitMinutes, leaving the run resumable", async () => {
    const h = loopHarness();
    const config = h.writeConfig("push", { until: "test -f pushed.txt", maxWaitMinutes: 0.01 });
    const context = h.context();
    expect(await main(["loop", "start", config], context)).toBe(3);
    expect(getRun(h.db, 1)).toMatchObject({ status: "stopped" });
    expect(getRun(h.db, 1)?.stopReason).toContain("maxWaitMinutes");
    expect(context.output.join("\n")).toContain("loop resume 1");
  });
});

describe("stopping and resuming", () => {
  it("stops on SIGTERM, kills the agent's whole process group, and can be resumed", async () => {
    const h = loopHarness();
    const config = h.writeConfig("slow", {
      until: "test -f resumed.txt",
      iterationTimeoutMinutes: 5,
    });
    const { child, done } = h.spawnCli(["loop", "start", config]);
    cleanup.push(() => killQuietly(child));
    const grandchild = Number(
      await waitFor(() =>
        existsSync(join(h.project, "grandchild.pid")) ? h.read("grandchild.pid") : null,
      ),
    );
    expect(isAlive(grandchild)).toBe(true);

    child.kill("SIGTERM");
    const result = await done;
    expect(result.code).toBe(3);
    expect(result.out).toContain("agent-escalate loop resume 1");
    await waitFor(() => !isAlive(grandchild));
    expect(getRun(h.db, 1)).toMatchObject({
      status: "stopped",
      stopReason: "Interrupted by a signal.",
    });

    // Resume after fixing the config: the same session continues.
    const session = getRun(h.db, 1)?.sessionId;
    const fixed = h.writeConfig("ok", { until: "true" });
    writeFileSync(config, readFileSync(fixed, "utf8"));
    expect(await main(["loop", "resume", "1"], h.context())).toBe(0);
    expect(h.lines("runs.log").at(-1)).toMatch(new RegExp(`^resume ${session} `));
    expect(h.read("prompt-resume.txt")).toContain("interrupted");
    expect(getRun(h.db, 1)?.status).toBe("done");
  }, 30_000);

  it("also stops on SIGINT", async () => {
    const h = loopHarness();
    const { child, done } = h.spawnCli(["loop", "start", h.writeConfig("slow")]);
    cleanup.push(() => killQuietly(child));
    await waitFor(() => existsSync(join(h.project, "grandchild.pid")));
    child.kill("SIGINT");
    expect((await done).code).toBe(3);
    expect(getRun(h.db, 1)?.status).toBe("stopped");
  });

  it("continues a waiting run after the whole process died, as after a restart", async () => {
    const h = loopHarness();
    const config = h.writeConfig("push", { until: "test -f pushed.txt" });
    const { child, done } = h.spawnCli(["loop", "start", config]);
    cleanup.push(() => killQuietly(child));
    const request = await waitFor(() => openRequests(h)[0]);
    await waitFor(() => getRun(h.db, 1)?.status === "waiting");
    child.kill("SIGKILL");
    await done;
    expect(getRun(h.db, 1)?.status).toBe("waiting");

    await h.answer(request.id, "approve");
    const context = h.context();
    expect(await main(["loop", "resume", "1"], context)).toBe(0);
    expect(h.read("pushed.txt")).toBe("pushed\n");
    expect(h.lines("runs.log")).toHaveLength(2);
    expect(h.read("prompt-resume.txt")).toContain("APPROVED");
    expect(getRun(h.db, 1)?.status).toBe("done");
    expect(context.output.join("\n")).toContain("which was waiting");
  });

  it("resumes a run that crashed mid-iteration, still marked running", async () => {
    const h = loopHarness();
    const config = h.writeConfig("ok", { until: "true" });
    h.db.exec(
      `INSERT INTO loop_runs (name, project, directory, config_path, session_id, status, iteration, started_at, updated_at)
       VALUES ('fake', '${h.project}', '${h.project}', '${config}', 'sess-x', 'running', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    );
    expect(await main(["loop", "resume", "1"], h.context())).toBe(0);
    expect(h.lines("runs.log")[0]).toMatch(/^resume sess-x /);
  });

  it("keeps waiting on resume when a request is still open", async () => {
    const h = loopHarness();
    const config = h.writeConfig("push", { until: "test -f pushed.txt", maxWaitMinutes: 0.01 });
    expect(await main(["loop", "start", config], h.context())).toBe(3);
    const second = h.context();
    expect(await main(["loop", "resume", "1"], second)).toBe(3);
    expect(h.lines("runs.log")).toHaveLength(1);
    expect(second.output.join("\n")).toContain("Waiting for a person: #1");
  });

  it("refuses to resume a finished run", async () => {
    const h = loopHarness();
    await main(["loop", "start", h.writeConfig("ok")], h.context());
    const context = h.context();
    expect(await main(["loop", "resume", "1"], context)).toBe(2);
    expect(context.errors.join("\n")).toContain("already done");
    expect(await main(["loop", "resume", "9"], h.context())).toBe(2);
  });
});

describe("worktrees", () => {
  it("runs the agent in the worktree it was started from, sharing the main checkout's queue", async () => {
    const h = loopHarness();
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", h.project, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
        stdio: "ignore",
      });
    git("init");
    git("commit", "--allow-empty", "-m", "first");
    const worktree = join(h.root, "wt");
    git("worktree", "add", worktree);
    const config = h.writeConfig("ok", { until: "pwd -P > where.txt" });
    expect(await main(["loop", "start", config], h.context({ cwd: worktree }))).toBe(0);
    expect(readFileSync(join(worktree, "where.txt"), "utf8").trim()).toBe(worktree);
    expect(getRun(h.db, 1)).toMatchObject({ project: h.project, directory: worktree });
  });
});

describe("only one process drives a run", () => {
  it("refuses a second driver while the first is alive, and allows one once it is gone", async () => {
    const h = loopHarness();
    const config = h.writeConfig("push", { until: "test -f pushed.txt" });
    const { child, done } = h.spawnCli(["loop", "start", config]);
    cleanup.push(() => killQuietly(child));
    await waitFor(() => getRun(h.db, 1)?.status === "waiting");

    const second = h.context();
    expect(await main(["loop", "resume", "1"], second)).toBe(2);
    expect(second.errors.join("\n")).toContain(`already being driven by process ${child.pid}`);
    expect(h.lines("runs.log")).toHaveLength(1);

    child.kill("SIGKILL");
    await done;
    await h.answer(1, "approve");
    expect(await main(["loop", "resume", "1"], h.context())).toBe(0);
    expect(h.read("pushed.txt")).toBe("pushed\n");
  });

  it("lets a second driver in when the first stopped checking in", async () => {
    const h = loopHarness();
    const config = h.writeConfig("ok", { until: "true" });
    h.db.exec(
      `INSERT INTO loop_runs (name, project, directory, config_path, status, started_at, updated_at)
       VALUES ('fake', '${h.project}', '${h.project}', '${config}', 'waiting', 'x', 'x')`,
    );
    const { acquireLock, lockDirFor } = await import("../src/loop/lock.js");
    const dir = lockDirFor(h.env);
    const lock = acquireLock(dir, 1);
    expect(() => acquireLock(dir, 1)).toThrow(/already being driven/);
    lock.release();
    expect(() => acquireLock(dir, 1)).not.toThrow();
  });
});

describe("loop list and stop", () => {
  it("lists runs and stops one that is waiting, person only", async () => {
    const h = loopHarness();
    const config = h.writeConfig("push", { until: "test -f pushed.txt", maxWaitMinutes: 0.01 });
    await main(["loop", "start", config], h.context());
    const listed = h.context();
    expect(await main(["loop", "list"], listed)).toBe(0);
    expect(listed.output.join("\n")).toMatch(/^1 {2}stopped {3}iteration 1 {2}fake/);

    h.db.exec("UPDATE loop_runs SET status = 'waiting'");
    const agent = h.context({ env: { ...h.env, CLAUDECODE: "1" } });
    expect(await main(["loop", "stop", "1"], agent)).toBe(2);
    expect(agent.errors.join("\n")).toContain("own terminal");
    const noTty = h.context({ isInteractive: false });
    expect(await main(["loop", "stop", "1"], noTty)).toBe(2);
    expect(getRun(h.db, 1)?.status).toBe("waiting");

    const person = h.context();
    expect(await main(["loop", "stop", "1"], person)).toBe(0);
    expect(getRun(h.db, 1)).toMatchObject({
      status: "stopped",
      stopReason: "Stopped by a person.",
    });
    expect(await main(["loop", "stop", "1"], h.context())).toBe(2);
  });

  it("stops a live loop: the driver ends the agent and exits 3", async () => {
    const h = loopHarness();
    const { child, done } = h.spawnCli(["loop", "start", h.writeConfig("slow")]);
    cleanup.push(() => killQuietly(child));
    await waitFor(() => existsSync(join(h.project, "grandchild.pid")));
    expect(await main(["loop", "stop", "1"], h.context())).toBe(0);
    const result = await done;
    expect(result.code).toBe(3);
    expect(getRun(h.db, 1)?.stopReason).toBe("Stopped by a person.");
    await waitFor(() => !isAlive(Number(h.read("grandchild.pid"))));
  });

  it("says when there are no runs", async () => {
    const h = loopHarness();
    const context = h.context();
    expect(await main(["loop", "list"], context)).toBe(0);
    expect(context.output.join("\n")).toContain("No loop runs yet");
    expect(listRuns(h.db)).toHaveLength(0);
  });

  it("rejects unknown subcommands", async () => {
    const h = loopHarness();
    expect(await main(["loop"], h.context())).toBe(2);
    expect(await main(["loop", "fly"], h.context())).toBe(2);
    expect(await main(["loop", "start"], h.context())).toBe(2);
  });
});
