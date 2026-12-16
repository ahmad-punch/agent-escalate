import { text } from "node:stream/consumers";
import { type Command, type CommandContext, type CommandMap, UsageError } from "./command.js";
import { escalationCommands } from "./commands/escalation.js";
import { memoryCommands } from "./commands/memory.js";
import { type Db, openDb } from "./db.js";
import { VERSION } from "./version.js";

const commands: CommandMap = { ...escalationCommands, ...memoryCommands };

export function createContext(): { context: CommandContext; close: () => void } {
  let db: Db | undefined;
  return {
    context: {
      db: () => {
        db ??= openDb();
        return db;
      },
      cwd: process.cwd(),
      env: process.env,
      now: () => new Date(),
      out: (line) => process.stdout.write(`${line}\n`),
      err: (line) => process.stderr.write(`${line}\n`),
      readStdin: () => text(process.stdin),
      isInteractive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    },
    close: () => db?.close(),
  };
}

export async function main(argv: string[], context: CommandContext): Promise<number> {
  const [name, ...args] = argv;
  if (name === undefined || name === "help" || name === "--help" || name === "-h") {
    context.out(overview());
    return 0;
  }
  if (name === "--version" || name === "-v") {
    context.out(VERSION);
    return 0;
  }
  const command = Object.hasOwn(commands, name) ? (commands[name] as Command) : undefined;
  if (!command) {
    context.err(`Unknown command "${name}". Run \`agent-escalate --help\` to list commands.`);
    return 2;
  }
  // Anything after `--` belongs to a wrapped program, including its own --help.
  const own = args.includes("--") ? args.slice(0, args.indexOf("--")) : args;
  if (own.includes("--help") || own.includes("-h")) {
    context.out(`${command.summary}\n\nUsage:\n  ${command.usage}`);
    return 0;
  }
  try {
    return await command.run(args, context);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    context.err(`error: ${message}`);
    if (error instanceof UsageError) context.err(`Usage: ${command.usage}`);
    return 2;
  }
}

function overview(): string {
  const width = Math.max(0, ...Object.keys(commands).map((name) => name.length));
  const rows = Object.entries(commands).map(
    ([name, command]) => `  ${name.padEnd(width)}  ${command.summary}`,
  );
  return [
    "agent-escalate: memory and a human decision queue for coding agents",
    "",
    "Commands:",
    ...rows,
    "",
    "Run `agent-escalate <command> --help` for details.",
  ].join("\n");
}
