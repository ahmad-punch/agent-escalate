import { z } from "zod";
import type { CommandContext } from "../command.js";
import { projectFor } from "../project.js";
import type { ActionVerdict } from "../queue.js";
import { requestAction } from "../queue.js";
import { actionHash, buildPreview } from "./action.js";
import { loadPolicy } from "./config.js";
import { evaluate, type PolicyDecision } from "./index.js";

const payloadSchema = z.object({
  hook_event_name: z.string().optional(),
  session_id: z.string().optional(),
  cwd: z.string().optional(),
  tool_name: z.string().min(1),
  tool_input: z.record(z.string(), z.unknown()).default({}),
});

type Payload = z.infer<typeof payloadSchema>;

/**
 * Claude Code's PreToolUse hook. It prints nothing for calls no rule covers, so normal
 * permissions stay in charge, and only ever says "allow" for a call a person approved.
 * If it cannot tell whether a call is guarded it exits 2, which blocks the call.
 */
export async function runPreToolUseHook(context: CommandContext): Promise<number> {
  let payload: Payload;
  try {
    payload = payloadSchema.parse(JSON.parse(await context.readStdin()));
  } catch (error) {
    return failClosed(context, `could not read the tool call (${describe(error)})`);
  }
  if (payload.hook_event_name !== undefined && payload.hook_event_name !== "PreToolUse") return 0;

  const cwd = payload.cwd ?? context.cwd;
  let decision: PolicyDecision;
  try {
    decision = evaluate(
      loadPolicy(cwd),
      { tool: payload.tool_name, input: payload.tool_input, cwd },
      context.env,
    );
  } catch (error) {
    return failClosed(context, `could not check the policy (${describe(error)})`);
  }
  if (decision.kind === "pass") return 0;
  if (decision.kind === "deny") return respond(context, "deny", decision.reason);

  try {
    const verdict = requestAction(
      context.db(),
      {
        project: projectFor(cwd),
        sessionId: payload.session_id ?? null,
        loopRunId: loopRunFrom(context.env),
        tool: payload.tool_name,
        hash: actionHash(payload.tool_name, payload.tool_input, cwd),
        preview: buildPreview(payload.tool_name, payload.tool_input),
        reason: decision.reason,
        risk: decision.risk,
      },
      context.now(),
    );
    return respond(context, ...verdictReply(verdict));
  } catch (error) {
    return failClosed(context, `could not reach the request queue (${describe(error)})`);
  }
}

export function loopRunFrom(env: NodeJS.ProcessEnv): number | null {
  const value = env.AGENT_ESCALATE_LOOP_RUN;
  return value !== undefined && /^[1-9]\d*$/.test(value) ? Number(value) : null;
}

function verdictReply({ verdict, escalation }: ActionVerdict): ["allow" | "deny", string] {
  const id = `#${escalation.id}`;
  if (verdict === "allow")
    return ["allow", `A person approved request ${id}. It covers this call once.`];
  if (verdict === "deny") {
    const note = escalation.note ? ` They said: ${escalation.note}` : "";
    return [
      "deny",
      `A person refused request ${id}.${note} Do not do this, and do not try another way to get the same result. Carry on with anything that does not need it, or end your turn and explain what you could not do.`,
    ];
  }
  return [
    "deny",
    `This call needs a person's approval and has not run. It is request ${id} (${escalation.risk} risk): ${escalation.context ?? "guarded by policy"} ` +
      "Do not retry it or try another way to get the same result. Finish anything that does not depend on it, then end your turn; " +
      "you will be told the answer when you are resumed.",
  ];
}

function respond(context: CommandContext, decision: "allow" | "deny", reason: string): number {
  context.out(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: decision,
        permissionDecisionReason: reason,
      },
    }),
  );
  return 0;
}

function failClosed(context: CommandContext, problem: string): number {
  context.err(
    `agent-escalate: ${problem}. The call was blocked because it could not be checked. ` +
      "Tell the person; they can run `agent-escalate inbox` or fix the install.",
  );
  return 2;
}

function describe(error: unknown): string {
  return error instanceof Error
    ? error.message.split("\n")[0]?.slice(0, 200) || "error"
    : String(error);
}
