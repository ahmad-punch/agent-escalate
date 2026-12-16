import { createInterface } from "node:readline/promises";
import { parseFlags, parseId } from "../cli-args.js";
import { type Command, type CommandContext, type CommandMap, UsageError } from "../command.js";
import { ageOf, renderDetail, renderRequest, safeText } from "../inbox.js";
import { serveMcp } from "../mcp.js";
import { loopRunFrom, runPreToolUseHook } from "../policy/hook.js";
import { projectFor } from "../project.js";
import {
  answerEscalation,
  askQuestion,
  cancelEscalation,
  getEscalation,
  listDecisions,
  listEscalations,
  retireDecision,
} from "../queue.js";
import { redact } from "../redact.js";
import type { Escalation, Risk } from "../types.js";
import { loopCommands } from "./loop.js";

/** Asks the person something at the keyboard and returns what they typed. */
export type Prompt = (question: string) => Promise<string>;

/** Environment variables that only an agent session sets. */
const AGENT_MARKERS = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_PROJECT_DIR",
  "AGENT_ESCALATE_LOOP_RUN",
  "CODEX_SANDBOX",
  "GEMINI_CLI",
  "CURSOR_AGENT",
  "OPENCODE",
];

const RISKS: readonly Risk[] = ["low", "medium", "high"];
const EXIT_WAITING = 3;

/**
 * Refuses unless a person is at a terminal outside any agent session. This stops an
 * agent that runs the command by accident; the PreToolUse hook is what stops one that
 * tries on purpose.
 */
export function requirePerson(context: CommandContext, command: string): void {
  const marker = AGENT_MARKERS.find((name) => context.env[name]);
  if (marker) {
    throw new Error(
      `\`agent-escalate ${command}\` is for a person, and this looks like an agent session (${marker} is set). Run it in your own terminal.`,
    );
  }
  if (!context.isInteractive) {
    throw new Error(
      `\`agent-escalate ${command}\` needs a person at a terminal, and this is not one. Run it in your own terminal.`,
    );
  }
}

const readLinePrompt: Prompt = async (question) => {
  const lines = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await lines.question(question);
  } finally {
    lines.close();
  }
};

export function makeEscalationCommands(prompt: Prompt): CommandMap {
  return {
    "hook-pre-tool-use": hookCommand,
    inbox: inboxCommand,
    show: showCommand,
    answer: answerCommand(prompt),
    cancel: cancelCommand,
    decisions: decisionsCommand,
    retire: retireCommand,
    ask: askCommand,
    mcp: mcpCommand,
    ...loopCommands,
  };
}

const hookCommand: Command = {
  summary: "Claude Code PreToolUse hook: hold guarded tool calls for a person",
  usage:
    "agent-escalate hook-pre-tool-use   (reads the hook JSON on stdin; installed by `agent-escalate install`)",
  run: (_args, context) => runPreToolUseHook(context),
};

const inboxCommand: Command = {
  summary: "List the requests waiting for you",
  usage: "agent-escalate inbox [--all-projects] [--json]",
  run(args, context) {
    const { values, positionals } = parseFlags(args, {
      "all-projects": { type: "boolean" },
      json: { type: "boolean" },
    });
    if (positionals.length > 0) throw new UsageError(`Unexpected argument "${positionals[0]}".`);
    const project = values["all-projects"] ? undefined : projectFor(context.cwd);
    const open = listEscalations(context.db(), { status: "open", ...(project ? { project } : {}) });
    if (values.json) {
      context.out(JSON.stringify(open, null, 2));
      return 0;
    }
    if (open.length === 0) {
      context.out(project ? `Nothing is waiting in ${safeText(project)}.` : "Nothing is waiting.");
      return 0;
    }
    const noun = open.length === 1 ? "request" : "requests";
    context.out(
      `${open.length} open ${noun}${project ? ` in ${safeText(project)}` : " in all projects"}\n`,
    );
    context.out(
      open
        .map((item) => renderRequest(item, context.now(), { showProject: !project }))
        .join("\n\n"),
    );
    return 0;
  },
};

const showCommand: Command = {
  summary: "Show one request in full",
  usage: "agent-escalate show <id>",
  run(args, context) {
    const { positionals } = parseFlags(args, {});
    const id = parseId(positionals[0], "request number");
    const item = getEscalation(context.db(), id);
    if (!item) throw new Error(`There is no request #${id}. Run \`agent-escalate inbox\`.`);
    context.out(renderDetail(item, context.now()));
    return 0;
  },
};

function answerCommand(prompt: Prompt): Command {
  return {
    summary: "Answer a request (run in your own terminal)",
    usage:
      "agent-escalate answer <id> <answer> [--note <text>] [--no-remember]\n" +
      "  approvals: answer approve or deny\n" +
      "  questions: answer an option number or type your own answer\n" +
      "  --note <text>    a note the agent will be shown\n" +
      "  --no-remember    do not reuse this answer when the same question comes up again",
    async run(args, context) {
      requirePerson(context, "answer");
      const { values, positionals } = parseFlags(args, {
        note: { type: "string" },
        "no-remember": { type: "boolean" },
      });
      const id = parseId(positionals[0], "request number");
      const item = getEscalation(context.db(), id);
      if (!item) throw new Error(`There is no request #${id}. Run \`agent-escalate inbox\`.`);
      if (item.status !== "open") throw new Error(`Request #${id} is already ${item.status}.`);
      const answer = resolveAnswer(item, positionals.slice(1).join(" "));
      if (item.kind === "approval" && answer === "approve" && item.risk === "high") {
        if (!(await confirmHighRisk(item, prompt, context))) {
          context.err(`Not confirmed. Request #${id} is still waiting.`);
          return 1;
        }
      }
      answerEscalation(
        context.db(),
        id,
        { answer, note: values.note ?? null, remember: !values["no-remember"] },
        context.now(),
      );
      context.out(confirmation(item, answer, !values["no-remember"]));
      return 0;
    },
  };
}

function resolveAnswer(item: Escalation, given: string): string {
  const answer = given.trim();
  if (answer === "") throw new UsageError(`Say how to answer request #${item.id}.`);
  if (item.kind === "approval") {
    if (answer !== "approve" && answer !== "deny") {
      throw new UsageError(`Request #${item.id} is an approval. Answer "approve" or "deny".`);
    }
    return answer;
  }
  if (/^\d+$/.test(answer) && item.options.length > 0) {
    const chosen = item.options[Number(answer) - 1];
    if (chosen === undefined) {
      throw new UsageError(
        `Choose an option from 1 to ${item.options.length}, or type your own answer.`,
      );
    }
    return chosen;
  }
  return answer;
}

async function confirmHighRisk(
  item: Escalation,
  prompt: Prompt,
  context: CommandContext,
): Promise<boolean> {
  context.out(renderRequest(item, context.now()));
  const typed = await prompt(
    `\nThis is high risk. Type the request number (${item.id}) to approve: `,
  );
  return typed.trim() === String(item.id);
}

function confirmation(item: Escalation, answer: string, remember: boolean): string {
  if (item.kind === "approval") {
    return answer === "approve"
      ? `Approved request #${item.id}. The agent may run that exact call once, within 24 hours.`
      : `Refused request #${item.id}. The agent will be told not to do it.`;
  }
  const kept = remember
    ? " The same question will be answered this way next time; undo with `agent-escalate retire`."
    : "";
  return `Answered request #${item.id}: ${safeText(answer)}.${kept}`;
}

const cancelCommand: Command = {
  summary: "Withdraw an open request (run in your own terminal)",
  usage: "agent-escalate cancel <id>",
  run(args, context) {
    requirePerson(context, "cancel");
    const id = parseId(parseFlags(args, {}).positionals[0], "request number");
    if (!cancelEscalation(context.db(), id, context.now())) {
      throw new Error(`Request #${id} is not open. Run \`agent-escalate inbox\`.`);
    }
    context.out(`Cancelled request #${id}.`);
    return 0;
  },
};

const decisionsCommand: Command = {
  summary: "List answers you have given that are reused",
  usage: "agent-escalate decisions [--json]",
  run(args, context) {
    const { values } = parseFlags(args, { json: { type: "boolean" } });
    const decisions = listDecisions(context.db(), projectFor(context.cwd));
    if (values.json) {
      context.out(JSON.stringify(decisions, null, 2));
      return 0;
    }
    if (decisions.length === 0) {
      context.out("No decisions yet. Answers to questions are kept here for reuse.");
      return 0;
    }
    for (const item of decisions) {
      const note = item.note ? `  (${safeText(item.note)})` : "";
      context.out(
        `#${item.id}  ${safeText(item.question)} -> ${safeText(item.answer)}${note}  ${ageOf(item.createdAt, context.now())}`,
      );
    }
    context.out("\nStop reusing one with `agent-escalate retire <decision-id>`.");
    return 0;
  },
};

const retireCommand: Command = {
  summary: "Stop reusing a decision (run in your own terminal)",
  usage: "agent-escalate retire <decision-id>",
  run(args, context) {
    requirePerson(context, "retire");
    const id = parseId(parseFlags(args, {}).positionals[0], "decision number");
    if (!retireDecision(context.db(), id, context.now())) {
      throw new Error(`There is no live decision #${id}. Run \`agent-escalate decisions\`.`);
    }
    context.out(`Retired decision #${id}. The question will be asked again.`);
    return 0;
  },
};

const askCommand: Command = {
  summary: "Ask a person a question from a shell script or agent",
  usage:
    "agent-escalate ask <question> [--option <text>]... [--recommend <text>] [--risk low|medium|high] [--context <text>]\n" +
    "  prints the answer and exits 0 when a person already decided this;\n" +
    "  otherwise prints the request number and exits 3: finish what you can, then stop and wait",
  run(args, context) {
    const { values, positionals } = parseFlags(args, {
      option: { type: "string", multiple: true },
      recommend: { type: "string" },
      risk: { type: "string" },
      context: { type: "string" },
    });
    const question = positionals.join(" ").trim();
    if (question === "") throw new UsageError("Give the question to ask.");
    const risk = (values.risk ?? "medium") as Risk;
    if (!RISKS.includes(risk))
      throw new UsageError(`--risk must be low, medium or high, not "${values.risk}".`);
    const result = askQuestion(
      context.db(),
      {
        project: projectFor(context.cwd),
        sessionId: null,
        loopRunId: loopRunFrom(context.env),
        question: redact(question),
        options: (values.option ?? []).map(redact),
        recommended: values.recommend === undefined ? null : redact(values.recommend),
        risk,
        context: values.context === undefined ? null : redact(values.context),
      },
      context.now(),
    );
    if (result.status === "decided") {
      context.out(result.decision.answer);
      if (result.decision.note) context.out(`note: ${result.decision.note}`);
      return 0;
    }
    context.out(
      `Request #${result.escalation.id} is waiting for a person. Do not act on this decision yet; ` +
        `finish anything independent, then stop. Check later with \`agent-escalate show ${result.escalation.id}\`.`,
    );
    return EXIT_WAITING;
  },
};

const mcpCommand: Command = {
  summary: "Run the MCP server that lets an agent ask for decisions",
  usage:
    "agent-escalate mcp   (stdio; register it with `claude mcp add agent-escalate -- agent-escalate mcp`)",
  run: (_args, context) => serveMcp(context),
};

export const escalationCommands: CommandMap = makeEscalationCommands(readLinePrompt);
