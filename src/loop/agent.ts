import { spawn } from "node:child_process";

const KILL_GRACE_MS = 5_000;
const OUTPUT_TAIL_BYTES = 8_192;
const PIPE_DRAIN_MS = 1_000;

export interface AgentRun {
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  /** Called every `pollMs` while the child runs; return true to stop it. */
  shouldStop: () => boolean;
  pollMs: number;
  signal: AbortSignal;
}

export interface AgentResult {
  code: number | null;
  /** The last few KB the program printed. */
  output: string;
  timedOut: boolean;
  /** Stopped because a person or a signal asked, not because it finished. */
  stopped: boolean;
  startError: string | null;
}

function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // The group is already gone.
  }
}

/**
 * Runs a program without a shell and with stdin closed, in its own process group so that
 * stopping it also stops anything it started.
 */
export function runAgent(run: AgentRun): Promise<AgentResult> {
  return new Promise((resolve) => {
    const [command, ...args] = run.argv as [string, ...string[]];
    const child = spawn(command, args, {
      cwd: run.cwd,
      env: run.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
      shell: false,
    });
    let output = "";
    let timedOut = false;
    let stopped = false;
    let settled = false;
    const keep = (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-OUTPUT_TAIL_BYTES);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);

    const terminate = () => {
      killGroup(child.pid, "SIGTERM");
      setTimeout(() => killGroup(child.pid, "SIGKILL"), KILL_GRACE_MS).unref();
    };
    const stop = () => {
      stopped = true;
      terminate();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, run.timeoutMs);
    const poll = setInterval(() => {
      if (run.shouldStop()) stop();
    }, run.pollMs);
    run.signal.addEventListener("abort", stop, { once: true });

    const finish = (code: number | null, startError: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(poll);
      run.signal.removeEventListener("abort", stop);
      killGroup(child.pid, "SIGKILL");
      resolve({ code, output, timedOut, stopped, startError });
    };
    child.once("error", (error) => finish(null, error.message));
    let exitCode: number | null = null;
    child.once("exit", (code) => {
      exitCode = code;
      if (run.signal.aborted) stopped = true;
      // Closing the group also closes the pipes a lingering grandchild may hold open.
      killGroup(child.pid, "SIGKILL");
      setTimeout(() => finish(code, null), PIPE_DRAIN_MS).unref();
    });
    child.once("close", (code) => finish(exitCode ?? code, null));
  });
}
