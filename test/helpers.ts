import type { CommandContext } from "../src/command.js";
import { type Db, openDb } from "../src/db.js";

export interface TestContext extends CommandContext {
  output: string[];
  errors: string[];
}

/** A context over an in-memory database, with a fixed clock and captured output. */
export function testContext(
  overrides: Partial<CommandContext> & { stdin?: string } = {},
): TestContext {
  const { stdin, ...rest } = overrides;
  const output: string[] = [];
  const errors: string[] = [];
  let db: Db | undefined;
  return {
    db: () => {
      db ??= openDb(":memory:");
      return db;
    },
    cwd: "/work/app",
    env: {},
    now: () => new Date("2026-12-16T10:00:00.000Z"),
    out: (line) => output.push(line),
    err: (line) => errors.push(line),
    readStdin: async () => stdin ?? "",
    isInteractive: true,
    ...rest,
    output,
    errors,
  };
}
