import type { Risk } from "../types.js";
import { canonicalJson } from "./action.js";
import type { Policy } from "./config.js";
import { type ParsedCommand, parseCommand } from "./invocations.js";
import { type Finding, protectedFindings, type ToolCall } from "./protected.js";
import { type CompiledRule, RISK_ORDER } from "./rules.js";

export type PolicyDecision =
  | { kind: "pass" }
  | { kind: "deny"; ids: string[]; reason: string }
  | { kind: "ask"; ids: string[]; reason: string; risk: Risk };

/** Tools that cannot change anything, which stay usable when the policy file is broken. */
const READ_ONLY_TOOLS = new Set([
  "Read",
  "Glob",
  "Grep",
  "LS",
  "NotebookRead",
  "TodoRead",
  "TodoWrite",
  "WebSearch",
  "WebFetch",
  "Task",
  "Agent",
  "ExitPlanMode",
  "BashOutput",
  "KillShell",
]);
const OWN_TOOL_PREFIX = "mcp__agent-escalate__";

/**
 * Decides whether a tool call needs a person. Deny means it is never filed, ask means
 * it goes to the queue, pass leaves the decision to Claude Code's own permissions.
 */
export function evaluate(policy: Policy, call: ToolCall, env: NodeJS.ProcessEnv): PolicyDecision {
  const parsed = parseBash(call);
  const findings = parsed.findings;
  const protectedOnes = protectedFindings(call, parsed.command, env);
  const denied = protectedOnes.filter((item) => item.action === "deny");
  if (denied.length > 0)
    return { kind: "deny", ids: ids(denied), reason: denied[0]?.reason as string };

  const asks: Finding[] = [
    ...findings,
    ...protectedOnes,
    ...ruleFindings(policy.rules, call, parsed.command),
  ];
  if (policy.broken !== null && !isReadOnly(call.tool)) {
    asks.push({
      id: "policy-broken",
      action: "ask",
      reason: `The policy file is broken, so every change needs approval until it is fixed. ${firstLine(policy.broken)}`,
      risk: "high",
    });
  }
  if (asks.length === 0) return { kind: "pass" };
  return {
    kind: "ask",
    ids: ids(asks),
    reason: [...new Set(asks.map((item) => item.reason))].join(" "),
    risk: asks.reduce<Risk>(
      (top, item) => (RISK_ORDER[item.risk] > RISK_ORDER[top] ? item.risk : top),
      "low",
    ),
  };
}

function ids(findings: Finding[]): string[] {
  return [...new Set(findings.map((item) => item.id))];
}

function firstLine(text: string): string {
  return text.split("\n")[0] as string;
}

function isReadOnly(tool: string): boolean {
  return READ_ONLY_TOOLS.has(tool) || tool.startsWith(OWN_TOOL_PREFIX);
}

/** A Bash call that cannot be read cannot be judged, so it asks. */
function parseBash(call: ToolCall): { command: ParsedCommand | null; findings: Finding[] } {
  if (call.tool !== "Bash") return { command: null, findings: [] };
  const source = call.input.command;
  const fail = (reason: string) => ({
    command: null,
    findings: [{ id: "unreadable-command", action: "ask" as const, reason, risk: "high" as const }],
  });
  if (typeof source !== "string") return fail("The Bash call has no command text to check.");
  try {
    return { command: parseCommand(source), findings: [] };
  } catch (error) {
    return fail(`The command could not be analysed: ${(error as Error).message}.`);
  }
}

function ruleFindings(
  rules: CompiledRule[],
  call: ToolCall,
  command: ParsedCommand | null,
): Finding[] {
  const json = call.tool === "Bash" ? "" : canonicalJson(call.input);
  return rules
    .filter((compiled) => compiled.tool.test(call.tool) && ruleMatches(compiled, command, json))
    .map(({ rule }) => ({ id: rule.id, action: "ask", reason: rule.reason, risk: rule.risk }));
}

function ruleMatches(compiled: CompiledRule, command: ParsedCommand | null, json: string): boolean {
  const { match, unless, rule } = compiled;
  if (match === null) return true;
  const texts = command
    ? rule.scope === "command"
      ? [command.text]
      : command.invocations.map((item) => item.text)
    : [json];
  return texts.some((text) => match.test(text) && !unless?.test(text));
}
