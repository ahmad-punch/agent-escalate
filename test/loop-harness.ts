import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeEscalationCommands } from "../src/commands/escalation.js";
import { type Db, openDb } from "../src/db.js";
import { buildCli } from "./build.js";
import { testContext } from "./helpers.js";

export const FAKE_AGENT = join(process.cwd(), "test", "fixtures", "fake-agent.mjs");

export interface LoopOverrides {
  [key: string]: unknown;
}

/** A temp project, database and home, with a fake agent that can be pointed at any behaviour. */
export function loopHarness() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ae-loop-")));
  const project = join(root, "project");
  const home = join(root, "home");
  mkdirSync(project);
  mkdirSync(home);
  const dbPath = join(root, "queue.db");
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, AGENT_ESCALATE_DB: dbPath };
  const db: Db = openDb(dbPath);
  const cli = buildCli();

  const agentArgv = (behavior: string, phase: "fresh" | "resume") => [
    process.execPath,
    FAKE_AGENT,
    behavior,
    phase,
    "{session}",
    "{prompt}",
    cli,
  ];

  /** Writes a loop config for a fake behaviour and returns its path. */
  const writeConfig = (behavior: string, overrides: LoopOverrides = {}, name = "loop.json") => {
    const path = join(root, name);
    writeFileSync(
      path,
      JSON.stringify({
        name: "fake",
        prompt: "do the work",
        maxIterations: 5,
        maxMinutes: 5,
        pollSeconds: 0.05,
        agent: agentArgv(behavior, "fresh"),
        resume: agentArgv(behavior, "resume"),
        ...overrides,
      }),
    );
    return path;
  };

  const context = (more: Parameters<typeof testContext>[0] = {}) =>
    // The real clock: the spawned hook reads it too, and approvals expire after 24 hours.
    testContext({ db: () => db, cwd: project, env, now: () => new Date(), ...more });

  /** The person at the keyboard, answering through the real command. */
  const answer = async (id: number, text: string, note?: string) => {
    const command = makeEscalationCommands(async () => String(id)).answer;
    const out = context();
    const code = await command?.run([String(id), text, ...(note ? ["--note", note] : [])], out);
    if (code !== 0) throw new Error(`answer failed: ${out.errors.join(" ")}`);
  };

  const read = (file: string) => readFileSync(join(project, file), "utf8");
  const lines = (file: string) => read(file).trim().split("\n");

  /** Runs the built CLI as a separate process, for tests that need real signals. */
  const spawnCli = (args: string[], extraEnv: NodeJS.ProcessEnv = {}) => {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: project,
      env: { ...env, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const done = new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      let out = "";
      let err = "";
      child.stdout.on("data", (chunk) => {
        out += chunk;
      });
      child.stderr.on("data", (chunk) => {
        err += chunk;
      });
      child.once("close", (code) => resolve({ code, out, err }));
    });
    return { child, done };
  };

  return { root, project, home, env, db, cli, writeConfig, context, answer, read, lines, spawnCli };
}

export async function waitFor<T>(
  check: () => T | null | undefined | false,
  timeoutMs = 20_000,
): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function killQuietly(child: ChildProcess): void {
  try {
    child.kill("SIGKILL");
  } catch {
    // already gone
  }
}
