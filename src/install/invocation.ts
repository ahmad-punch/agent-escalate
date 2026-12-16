import { accessSync, constants, realpathSync } from "node:fs";
import { delimiter, join } from "node:path";

/** How a shell or Claude Code starts this program. */
export interface Invocation {
  command: string;
  /** Arguments that come before the subcommand. */
  prefix: string[];
}

const NAME = "agent-escalate";

/** The bare name when it is on PATH; otherwise this exact node and script, so hooks still work. */
export function resolveInvocation(env: NodeJS.ProcessEnv, script = process.argv[1]): Invocation {
  if (onPath(NAME, env.PATH ?? "") || script === undefined) return { command: NAME, prefix: [] };
  return { command: process.execPath, prefix: [realpathOr(script)] };
}

export function shellCommand(invocation: Invocation, ...args: string[]): string {
  return [invocation.command, ...invocation.prefix, ...args].map(shellQuote).join(" ");
}

export function shellQuote(word: string): string {
  return /^[A-Za-z0-9_./:@%+=-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}

function onPath(name: string, path: string): boolean {
  return path.split(delimiter).some((dir) => {
    if (dir === "") return false;
    try {
      accessSync(join(dir, name), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

function realpathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}
