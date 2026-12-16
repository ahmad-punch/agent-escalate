import { spawn } from "node:child_process";
import { safeText } from "./inbox.js";
import type { Escalation } from "./types.js";

const NOTIFIER_TIMEOUT_MS = 10_000;
const FIELD_LIMIT = 500;

export interface NotifyOptions {
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** Where the default line and terminal bell go. */
  write: (text: string) => void;
}

/**
 * Tells a person a request is waiting. With a configured command it runs that, without a
 * shell, and otherwise rings the terminal bell. Never throws: a broken notifier must not
 * stop a loop.
 */
export async function notify(
  argv: string[] | null,
  item: Escalation,
  options: NotifyOptions,
): Promise<void> {
  options.write(
    `\u0007agent-escalate: request #${item.id} (${item.risk}) needs a person: ${line(item.question)}\n`,
  );
  if (argv === null || argv[0] === undefined) return;
  await runNotifier(argv, item, options).catch(() => undefined);
}

function line(text: string): string {
  return safeText(text).replace(/\s+/g, " ").trim().slice(0, FIELD_LIMIT);
}

function runNotifier(argv: string[], item: Escalation, options: NotifyOptions): Promise<void> {
  return new Promise((resolve) => {
    const [command, ...args] = argv as [string, ...string[]];
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: {
        ...options.env,
        AGENT_ESCALATE_ID: String(item.id),
        AGENT_ESCALATE_QUESTION: line(item.question),
        AGENT_ESCALATE_RISK: item.risk,
      },
      stdio: "ignore",
      timeout: NOTIFIER_TIMEOUT_MS,
      shell: false,
    });
    child.once("error", () => resolve());
    child.once("close", () => resolve());
  });
}
