import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { CommandContext } from "./command.js";
import type { Db } from "./db.js";
import { loopRunFrom } from "./policy/hook.js";
import { projectFor } from "./project.js";
import { askQuestion, getEscalation, listDecisions } from "./queue.js";
import { redact } from "./redact.js";
import type { Escalation } from "./types.js";
import { VERSION } from "./version.js";

export interface McpDeps {
  db: Db;
  project: string;
  loopRunId: number | null;
  now: () => Date;
}

const ASK_DESCRIPTION =
  "Ask the human a question and wait for their decision. Use it when the task needs a choice only a person can make " +
  "(which approach, whether to proceed, a product or security trade-off) and guessing would be costly to undo. " +
  "Give 2-4 options and say which you recommend. Do not use it for things you can find out yourself. " +
  "If the reply says the request is waiting, finish any independent work and then end your turn: the person answers later, " +
  "and you will be resumed with the answer. Do not poll, and do not carry on as if the question were answered.";

const text = (message: string, isError = false) => ({
  content: [{ type: "text" as const, text: message }],
  ...(isError ? { isError: true } : {}),
});

/**
 * The agent's side of the queue. It can ask and look, never answer: there is deliberately
 * no tool that changes a request's status.
 */
export function createMcpServer(deps: McpDeps): McpServer {
  const server = new McpServer({ name: "agent-escalate", version: VERSION });

  server.registerTool(
    "ask_human",
    {
      description: ASK_DESCRIPTION,
      inputSchema: {
        question: z
          .string()
          .min(1)
          .max(2000)
          .describe("The decision needed, as one clear question."),
        options: z
          .array(z.string().min(1).max(300))
          .max(10)
          .optional()
          .describe("The choices you see."),
        recommended: z.string().max(300).optional().describe("The option you would pick, and why."),
        risk: z
          .enum(["low", "medium", "high"])
          .default("medium")
          .describe("How costly a wrong choice would be."),
        context: z
          .string()
          .max(4000)
          .optional()
          .describe("What the person needs to know to decide."),
      },
    },
    ({ question, options, recommended, risk, context }) => {
      const result = askQuestion(
        deps.db,
        {
          project: deps.project,
          sessionId: null,
          loopRunId: deps.loopRunId,
          question: redact(question),
          options: (options ?? []).map(redact),
          recommended: recommended === undefined ? null : redact(recommended),
          risk,
          context: context === undefined ? null : redact(context),
        },
        deps.now(),
      );
      if (result.status === "decided") {
        return text(
          `A person already decided this: ${result.decision.answer}${noteOf(result.decision.note)}`,
        );
      }
      return text(waitingMessage(result.escalation));
    },
  );

  server.registerTool(
    "check_request",
    {
      description:
        "Look up a request you filed, by the number you were given. Reports whether a person has answered. Use it only when asked to, or after being resumed; do not poll.",
      inputSchema: { id: z.number().int().positive().describe("The request number.") },
    },
    ({ id }) => {
      const item = getEscalation(deps.db, id);
      if (!item || item.project !== deps.project)
        return text(`There is no request #${id} in this project.`, true);
      return text(describeRequest(item));
    },
  );

  server.registerTool(
    "list_decisions",
    {
      description:
        "List the decisions a person has already made for this project, so you can follow them instead of asking again. High-risk ones are left out: ask those every time.",
    },
    () => {
      const decisions = listDecisions(deps.db, deps.project).filter((item) => item.risk !== "high");
      if (decisions.length === 0) return text("No decisions have been recorded for this project.");
      return text(
        decisions
          .map((item) => `- ${item.question} -> ${item.answer}${noteOf(item.note)}`)
          .join("\n"),
      );
    },
  );

  return server;
}

function noteOf(note: string | null): string {
  return note ? ` (note: ${note})` : "";
}

function waitingMessage(item: Escalation): string {
  return (
    `Request #${item.id} is waiting for a person. Do not continue with anything that depends on the answer. ` +
    "Finish any independent work, then end your turn; you will be told the answer when you are resumed."
  );
}

function describeRequest(item: Escalation): string {
  if (item.status === "open")
    return `Request #${item.id} is still waiting for a person. End your turn if you have nothing else to do.`;
  if (item.status === "cancelled")
    return `Request #${item.id} was cancelled. Do not assume an answer.`;
  const note = noteOf(item.note);
  if (item.kind === "approval") {
    return item.answer === "approve"
      ? `Request #${item.id} was approved${note}. Retry the exact same call once.`
      : `Request #${item.id} was refused${note}. Do not do it, and do not look for another way.`;
  }
  return `Request #${item.id} was answered: ${item.answer}${note}`;
}

/** Serves the tools over stdio for one project until the client disconnects. */
export async function serveMcp(context: CommandContext): Promise<number> {
  const server = createMcpServer({
    db: context.db(),
    project: projectFor(context.cwd),
    loopRunId: loopRunFrom(context.env),
    now: context.now,
  });
  const closed = new Promise<void>((resolve) => {
    server.server.onclose = resolve;
    // The SDK transport does not notice its client going away, so watch stdin for that.
    process.stdin.once("end", resolve);
  });
  await server.connect(new StdioServerTransport());
  await closed;
  await server.close();
  return 0;
}
