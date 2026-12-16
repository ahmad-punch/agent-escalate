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

/** A context whose database survives across commands, as it does on disk. */
export function sharedContext(overrides: Parameters<typeof testContext>[0] = {}) {
  const db = openDb(":memory:");
  const make = (more: Parameters<typeof testContext>[0] = {}) =>
    testContext({ db: () => db, ...overrides, ...more });
  return { db, make };
}

/** The JSON a Claude Code PreToolUse hook receives. */
export function hookInput(
  tool_name: string,
  tool_input: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    hook_event_name: "PreToolUse",
    session_id: "sess-1",
    cwd: "/work/app",
    tool_name,
    tool_input,
    ...extra,
  });
}
