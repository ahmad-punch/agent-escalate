import type { CommandContext } from "../command.js";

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
