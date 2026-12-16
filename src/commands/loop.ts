import { resolve } from "node:path";
import { parseFlags, parseId } from "../cli-args.js";
import { type Command, type CommandContext, type CommandMap, UsageError } from "../command.js";
import { ageOf, safeText } from "../inbox.js";
import { type LoopConfig, loadLoopConfig } from "../loop/config.js";
import { drive, type Outcome } from "../loop/driver.js";
import { hasGuardHook } from "../loop/guard.js";
import { acquireLock, lockDirFor, lockHolder } from "../loop/lock.js";
import { createRun, finishRun, getRun, listRuns } from "../loop/store.js";
import { notify } from "../notify.js";
import { loadPolicy } from "../policy/config.js";
import { checkoutFor, projectFor } from "../project.js";
import type { LoopRun } from "../types.js";
import { requirePerson } from "./person.js";

const EXIT_FAILED = 1;
const EXIT_STOPPED = 3;

const USAGE =
  "agent-escalate loop <command>\n" +
  "  start <config.json> [--no-guard]   run a new loop\n" +
  "  resume <run-id> [--no-guard]       continue a waiting or stopped run\n" +
  "  list [--all-projects]              show runs\n" +
  "  stop <run-id>                      stop a run (run in your own terminal)\n" +
  "  --no-guard   run even though the approval hook is not installed for this project\n" +
  "exit codes: 0 done, 1 failed or out of budget, 3 stopped (resume with `loop resume`)";

export const loopCommands: CommandMap = {
  loop: {
    summary: "Run an agent in a loop that waits for you when it needs a decision",
    usage: USAGE,
    async run(args, context) {
      const [sub, ...rest] = args;
      if (sub === "start") return startLoop(rest, context);
      if (sub === "resume") return resumeLoop(rest, context);
      if (sub === "list") return listLoops(rest, context);
      if (sub === "stop") return stopLoop(rest, context);
      throw new UsageError(
        sub === undefined
          ? "Say what to do: start, resume, list or stop."
          : `Unknown loop command "${sub}".`,
      );
    },
  } satisfies Command,
};

async function startLoop(args: string[], context: CommandContext): Promise<number> {
  const { values, positionals } = parseFlags(args, { "no-guard": { type: "boolean" } });
  const path = positionals[0];
  if (path === undefined || positionals.length > 1)
    throw new UsageError("Give the path to one loop config file.");
  const configPath = resolve(context.cwd, path);
  const config = loadLoopConfig(configPath);
  const project = projectFor(context.cwd);
  const directory = checkoutFor(context.cwd);
  requireGuard(context, directory, config, values["no-guard"] === true);
  const run = createRun(
    context.db(),
    { name: config.name, project, directory, configPath },
    context.now(),
  );
  context.out(`Started run ${run.id} (${safeText(config.name)}) in ${safeText(directory)}.`);
  return execute(context, run, config);
}

async function resumeLoop(args: string[], context: CommandContext): Promise<number> {
  const { values, positionals } = parseFlags(args, { "no-guard": { type: "boolean" } });
  const id = parseId(positionals[0], "run number");
  const known = getRun(context.db(), id);
  if (!known) throw new Error(`There is no run ${id}. Run \`agent-escalate loop list\`.`);
  refuseIfFinished(known);
  const lock = acquireLock(lockDirFor(context.env), id);
  try {
    const run = getRun(context.db(), id) as LoopRun;
    refuseIfFinished(run);
    const config = loadLoopConfig(run.configPath);
    requireGuard(context, run.directory, config, values["no-guard"] === true);
    context.out(`Resuming run ${id} (${safeText(run.name)}), which was ${run.status}.`);
    return await execute(context, run, config, lock);
  } finally {
    lock.release();
  }
}

function refuseIfFinished(run: LoopRun): void {
  if (run.status === "done" || run.status === "failed") {
    throw new Error(
      `Run ${run.id} is already ${run.status} (${run.stopReason ?? "no reason recorded"}). Start a new one with \`agent-escalate loop start\`.`,
    );
  }
}

function requireGuard(
  context: CommandContext,
  directory: string,
  config: LoopConfig,
  noGuard: boolean,
): void {
  if (hasGuardHook(directory, context.env)) return;
  if (noGuard || config.customAgent) {
    context.err(
      `warning: the approval hook is not installed for ${directory}, so guarded commands in this loop will not wait for a person. ` +
        "Run `agent-escalate install` to guard them.",
    );
    return;
  }
  throw new Error(
    `The approval hook is not installed for ${directory}, so the agent could run guarded commands (git push, rm -rf, deploys) without a person's approval. ` +
      "Run `agent-escalate install` first, or pass --no-guard to run anyway.",
  );
}

async function execute(
  context: CommandContext,
  run: LoopRun,
  config: LoopConfig,
  held?: { release: () => void },
): Promise<number> {
  const lock = held ?? acquireLock(lockDirFor(context.env), run.id);
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.on("SIGINT", abort);
  process.on("SIGTERM", abort);
  try {
    const notifier = loadPolicy(run.directory).notify;
    const outcome = await drive({
      db: context.db(),
      runId: run.id,
      config,
      env: context.env,
      now: context.now,
      log: (line) => context.out(`[run ${run.id}] ${line}`),
      notify: (item) =>
        notify(notifier, item, {
          env: context.env,
          cwd: run.directory,
          write: (text) => context.out(text.replace(/\n$/, "")),
        }),
      signal: controller.signal,
    });
    return report(context, run.id, outcome);
  } finally {
    process.off("SIGINT", abort);
    process.off("SIGTERM", abort);
    if (!held) lock.release();
  }
}

function report(context: CommandContext, id: number, outcome: Outcome): number {
  if (outcome.status === "done") {
    context.out(`Run ${id} is done. ${outcome.reason}`);
    return 0;
  }
  if (outcome.status === "failed") {
    context.err(`Run ${id} failed. ${outcome.reason}`);
    return EXIT_FAILED;
  }
  context.out(
    `Run ${id} stopped. ${outcome.reason} Resume it with: agent-escalate loop resume ${id}`,
  );
  return EXIT_STOPPED;
}

function listLoops(args: string[], context: CommandContext): number {
  const { values } = parseFlags(args, { "all-projects": { type: "boolean" } });
  const project = values["all-projects"] ? undefined : projectFor(context.cwd);
  const runs = listRuns(context.db(), project);
  if (runs.length === 0) {
    context.out("No loop runs yet. Start one with `agent-escalate loop start <config.json>`.");
    return 0;
  }
  for (const run of runs) {
    const where = project ? "" : `  ${safeText(run.project)}`;
    const why = run.stopReason && run.status !== "running" ? `  (${safeText(run.stopReason)})` : "";
    context.out(
      `${run.id}  ${run.status.padEnd(8)}  iteration ${run.iteration}  ${safeText(run.name)}  updated ${ageOf(run.updatedAt, context.now())}${where}${why}`,
    );
  }
  return 0;
}

function stopLoop(args: string[], context: CommandContext): number {
  requirePerson(context, "loop stop");
  const id = parseId(parseFlags(args, {}).positionals[0], "run number");
  const run = getRun(context.db(), id);
  if (!run) throw new Error(`There is no run ${id}. Run \`agent-escalate loop list\`.`);
  if (run.status !== "running" && run.status !== "waiting") {
    throw new Error(`Run ${id} is already ${run.status}.`);
  }
  finishRun(context.db(), id, "stopped", "Stopped by a person.");
  const driver = lockHolder(lockDirFor(context.env), id);
  if (driver !== null) process.kill(driver, "SIGTERM");
  context.out(`Stopped run ${id}. Resume it with: agent-escalate loop resume ${id}`);
  return 0;
}
