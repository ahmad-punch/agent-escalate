import { resolve } from "node:path";
import { type Command, type CommandContext, type CommandMap, UsageError } from "../command.js";
import { installCommands } from "../install/commands.js";
import { parseCount, parseOptions } from "../memory/args.js";
import { buildBrief } from "../memory/brief.js";
import { addInstruction, listInstructions, retireInstruction } from "../memory/instructions.js";
import { searchMessages, toFtsQuery } from "../memory/search.js";
import { projectFor } from "../project.js";
import { type SyncReport, syncTranscripts } from "../record/sync.js";
import {
  findTranscripts,
  transcriptsRoot,
  transcriptWithSubagents,
} from "../record/transcripts.js";

/** The session-start catch-up must not noticeably delay a session. */
const CATCH_UP_MS = 1_500;
const SESSION_END_MS = 10_000;

const sync: Command = {
  summary: "Record Claude Code transcripts into the searchable memory",
  usage: "agent-escalate sync [--project <dir>] [--transcripts <dir>]",
  async run(args, context) {
    const { values, positionals } = parseOptions(args, {
      project: { type: "string" },
      transcripts: { type: "string" },
    });
    rejectPositionals(positionals);
    const root = values.transcripts
      ? resolve(context.cwd, values.transcripts)
      : transcriptsRoot(context.env);
    const project = values.project ? projectFor(resolve(context.cwd, values.project)) : undefined;
    const report = await syncTranscripts(context.db(), findTranscripts(root, project), {
      now: context.now(),
    });
    printReport(report, context);
    return 0;
  },
};

const search: Command = {
  summary: "Search recorded conversations for words",
  usage: "agent-escalate search <words> [--all] [--limit <n>]",
  run(args, context) {
    // No search flag is short, so "-word" is a word to find, not a mistyped option.
    const dashed = args.filter((arg) => /^-[^-]/.test(arg));
    const { values, positionals } = parseOptions(
      args.filter((arg) => !dashed.includes(arg)),
      { all: { type: "boolean" }, limit: { type: "string" } },
    );
    const words = [...positionals, ...dashed].join(" ");
    if (toFtsQuery(words) === null) throw new UsageError("Give at least one word to search for.");
    const limit = parseCount(values.limit, 10, "--limit");
    const project = values.all ? null : projectFor(context.cwd);
    const hits = searchMessages(context.db(), words, { project, limit });
    if (hits.length === 0) {
      context.out("No matches.");
      return 0;
    }
    for (const hit of hits) {
      context.out(
        `${hit.at.slice(0, 10)}  ${hit.sessionId}  ${hit.role}/${hit.kind}  ${hit.snippet}`,
      );
    }
    return 0;
  },
};

const remember: Command = {
  summary: "Save a standing instruction for future sessions",
  usage: "agent-escalate remember <text> [--global]",
  run(args, context) {
    const { values, positionals } = parseOptions(args, { global: { type: "boolean" } });
    if (positionals.length === 0) throw new UsageError("Say what to remember.");
    const project = values.global ? null : projectFor(context.cwd);
    const { instruction, created } = addInstruction(
      context.db(),
      { text: positionals.join(" "), project },
      context.now(),
    );
    const scope = project === null ? "everywhere" : "this project";
    context.out(
      created
        ? `Remembered #${instruction.id} for ${scope}.`
        : `Already remembered as #${instruction.id}.`,
    );
    return 0;
  },
};

const instructions: Command = {
  summary: "List standing instructions that apply here",
  usage: "agent-escalate instructions",
  run(args, context) {
    const { positionals } = parseOptions(args, {});
    rejectPositionals(positionals);
    const items = listInstructions(context.db(), projectFor(context.cwd));
    if (items.length === 0) {
      context.out("No standing instructions. Add one with `agent-escalate remember <text>`.");
      return 0;
    }
    for (const item of items) {
      const scope = item.project === null ? "everywhere" : "this project";
      context.out(`#${item.id}  ${scope.padEnd(14)}${item.text}`);
    }
    return 0;
  },
};

const forget: Command = {
  summary: "Retire a standing instruction by id",
  usage: "agent-escalate forget <id>",
  run(args, context) {
    const { positionals } = parseOptions(args, {});
    const id = Number(positionals[0]);
    if (positionals.length !== 1 || !Number.isInteger(id) || id < 1) {
      throw new UsageError(
        "Give the id of one instruction, as shown by `agent-escalate instructions`.",
      );
    }
    if (!retireInstruction(context.db(), id, context.now())) {
      context.err(`No live instruction #${id}. See \`agent-escalate instructions\`.`);
      return 1;
    }
    context.out(`Forgot #${id}.`);
    return 0;
  },
};

const brief: Command = {
  summary: "Print what an agent should know when a session starts",
  usage: "agent-escalate brief",
  run(args, context) {
    const { positionals } = parseOptions(args, {});
    rejectPositionals(positionals);
    const text = buildBrief(context.db(), { project: projectFor(context.cwd) });
    context.out(text === "" ? "Nothing to brief yet." : text);
    return 0;
  },
};

interface HookInput {
  sessionId?: string | undefined;
  transcriptPath?: string | undefined;
  cwd?: string | undefined;
}

const hookSessionStart: Command = {
  summary: "Claude Code SessionStart hook: print the brief as session context",
  usage: "agent-escalate hook-session-start  (reads the hook JSON on stdin)",
  run: (_args, context) =>
    neverFail(context, "session-start", async () => {
      const input = await readHookInput(context);
      const project = projectFor(input.cwd ?? context.cwd);
      context.db();
      await catchUp(context, project, input);
      const additionalContext = buildBrief(context.db(), {
        project,
        currentSessionId: input.sessionId,
      });
      context.out(
        JSON.stringify({
          hookSpecificOutput: { hookEventName: "SessionStart", additionalContext },
        }),
      );
    }),
};

const hookSessionEnd: Command = {
  summary: "Claude Code SessionEnd hook: record the finished session",
  usage: "agent-escalate hook-session-end  (reads the hook JSON on stdin)",
  run: (_args, context) =>
    neverFail(context, "session-end", async () => {
      const { transcriptPath } = await readHookInput(context);
      if (!transcriptPath) throw new Error("the hook input has no transcript_path");
      await syncTranscripts(context.db(), transcriptWithSubagents(transcriptPath), {
        now: context.now(),
        deadline: Date.now() + SESSION_END_MS,
      });
    }),
};

export const memoryCommands: CommandMap = {
  sync,
  search,
  remember,
  instructions,
  forget,
  brief,
  "hook-session-start": hookSessionStart,
  "hook-session-end": hookSessionEnd,
  ...installCommands,
};

/** A hook that fails must not break the session it belongs to: say so once on stderr and exit 0. */
async function neverFail(
  context: CommandContext,
  hook: string,
  work: () => Promise<void>,
): Promise<number> {
  try {
    await work();
  } catch (error) {
    context.err(`agent-escalate ${hook} hook skipped: ${firstLine(error)}`);
  }
  return 0;
}

/** A person running the hook by hand has no JSON to give, so stdin is only read when piped. */
async function readHookInput(context: CommandContext): Promise<HookInput> {
  if (context.isInteractive) return {};
  const raw = (await context.readStdin()).trim();
  if (raw === "") return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("the hook input is not a JSON object");
  }
  const field = (name: string) => {
    const value = (parsed as Record<string, unknown>)[name];
    return typeof value === "string" && value !== "" ? value : undefined;
  };
  return {
    sessionId: field("session_id"),
    transcriptPath: field("transcript_path"),
    cwd: field("cwd"),
  };
}

/**
 * SessionEnd often never runs (the terminal closes, the process is killed), so each start
 * records whatever earlier sessions of this project left behind, within a short time limit.
 */
async function catchUp(context: CommandContext, project: string, input: HookInput): Promise<void> {
  try {
    const files = findTranscripts(transcriptsRoot(context.env), project).filter(
      (file) => file.path !== input.transcriptPath && file.parentId !== input.sessionId,
    );
    await syncTranscripts(context.db(), files, {
      now: context.now(),
      deadline: Date.now() + CATCH_UP_MS,
    });
  } catch (error) {
    context.err(`agent-escalate session-start catch-up skipped: ${firstLine(error)}`);
  }
}

function printReport(report: SyncReport, context: CommandContext): void {
  const parts = [
    `${report.sessions} ${report.sessions === 1 ? "session" : "sessions"}`,
    `${report.messages} new ${report.messages === 1 ? "message" : "messages"}`,
    `${report.skippedLines} skipped ${report.skippedLines === 1 ? "line" : "lines"}`,
  ];
  if (report.unreadable.length > 0) parts.push(`${report.unreadable.length} unreadable files`);
  const early = report.timedOut ? " Stopped early at the time limit." : "";
  context.out(`Synced ${parts.join(", ")}.${early}`);
  for (const failure of report.unreadable) context.err(`could not read ${failure}`);
}

function firstLine(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split("\n")[0] as string;
}

function rejectPositionals(positionals: string[]): void {
  if (positionals.length > 0) throw new UsageError(`Unexpected argument "${positionals[0]}".`);
}
