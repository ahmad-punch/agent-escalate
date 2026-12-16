import type { Db } from "./db.js";

export interface CommandContext {
  /** Opened on first use, so `--help` never creates a database. */
  db: () => Db;
  cwd: string;
  env: NodeJS.ProcessEnv;
  now: () => Date;
  out: (line: string) => void;
  err: (line: string) => void;
  readStdin: () => Promise<string>;
  /** True only when a person is at the keyboard. */
  isInteractive: boolean;
}

export interface Command {
  summary: string;
  usage: string;
  /** Resolves to the process exit code. */
  run: (args: string[], context: CommandContext) => Promise<number> | number;
}

export type CommandMap = Readonly<Record<string, Command>>;

/** A mistake in how the command was called. Printed without a stack; exits 2. */
export class UsageError extends Error {}
