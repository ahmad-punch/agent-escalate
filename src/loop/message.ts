import { safeText } from "../inbox.js";
import type { Escalation } from "../types.js";

/** What the agent is told when it is resumed: each answer made since it last heard. */
export function resumeMessage(answers: Escalation[]): string {
  const lines = ["A person has answered while you were waiting:", ""];
  for (const item of answers) lines.push(describeAnswer(item), "");
  lines.push("Carry on with the original task.");
  return lines.join("\n");
}

/** Sent when a run is picked up again with nothing to report. */
export function continueMessage(): string {
  return "This run was interrupted and has been restarted. Carry on with the original task from where you left off; check what is already done before repeating it.";
}

function describeAnswer(item: Escalation): string {
  const note = item.note ? ` Their note: ${safeText(item.note)}` : "";
  if (item.kind === "approval") {
    const call = safeText(item.actionPreview ?? item.question);
    return item.answer === "approve"
      ? `Request #${item.id} was APPROVED: ${call}\nRetry that exact same call now; it is allowed once.${note}`
      : `Request #${item.id} was REFUSED: ${call}\nDo not do it and do not look for another way to get the same result.${note}`;
  }
  return `Request #${item.id} (${safeText(item.question)}) was answered: ${safeText(item.answer ?? "")}${note}`;
}
