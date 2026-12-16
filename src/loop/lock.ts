import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { defaultDbPath } from "../db.js";

const HEARTBEAT_MS = 5_000;
const STALE_MS = 60_000;

export interface Lock {
  release: () => void;
}

interface LockInfo {
  pid: number;
}

/** Where lock files live: beside the database, or in the temp directory for an in-memory one. */
export function lockDirFor(env: NodeJS.ProcessEnv): string {
  const db = defaultDbPath(env);
  return join(db === ":memory:" ? join(tmpdir(), "agent-escalate") : dirname(db), "loop-locks");
}

function lockPath(dir: string, runId: number): string {
  return join(dir, `run-${runId}.lock`);
}

/** The process driving a run, if one is alive and still checking in. */
export function lockHolder(dir: string, runId: number, now: number = Date.now()): number | null {
  const path = lockPath(dir, runId);
  try {
    const info = JSON.parse(readFileSync(path, "utf8")) as LockInfo;
    const modified = statSync(path).mtimeMs;
    return isAlive(info.pid) && now - modified < STALE_MS ? info.pid : null;
  } catch {
    return null;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Claims a run so only one process drives it. A lock is stale when its process is gone or
 * has stopped checking in, which covers a crash and a machine that restarted.
 */
export function acquireLock(dir: string, runId: number): Lock {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = lockPath(dir, runId);
  for (let attempt = 0; attempt < 3; attempt++) {
    if (tryCreate(path)) return holdLock(path);
    const holder = lockHolder(dir, runId);
    if (holder !== null) {
      throw new Error(
        `Run ${runId} is already being driven by process ${holder}. Stop that process, or use \`agent-escalate loop stop ${runId}\`, first.`,
      );
    }
    // Moving it aside is atomic, so two processes taking over a stale lock cannot both win.
    try {
      renameSync(path, `${path}.stale-${process.pid}`);
      rmSync(`${path}.stale-${process.pid}`, { force: true });
    } catch {
      // Someone else took it over first; try to create again.
    }
  }
  throw new Error(`Could not lock run ${runId}. Try again.`);
}

function tryCreate(path: string): boolean {
  try {
    const fd = openSync(path, "wx", 0o600);
    writeSync(fd, JSON.stringify({ pid: process.pid } satisfies LockInfo));
    closeSync(fd);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

function holdLock(path: string): Lock {
  const beat = setInterval(() => {
    try {
      const now = new Date();
      utimesSync(path, now, now);
    } catch {
      // The file was removed; the next acquire will notice.
    }
  }, HEARTBEAT_MS);
  beat.unref();
  return {
    release() {
      clearInterval(beat);
      try {
        const info = JSON.parse(readFileSync(path, "utf8")) as LockInfo;
        if (info.pid === process.pid) rmSync(path, { force: true });
      } catch {
        // Already gone.
      }
    },
  };
}
