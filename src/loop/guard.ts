import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const HOOK_COMMAND = "hook-pre-tool-use";

/** Settings files Claude Code reads, from the project and from the user. */
function settingsFiles(project: string, env: NodeJS.ProcessEnv): string[] {
  const userDir = env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude");
  return [
    join(project, ".claude", "settings.json"),
    join(project, ".claude", "settings.local.json"),
    join(userDir, "settings.json"),
  ];
}

/** True when a PreToolUse hook running `agent-escalate hook-pre-tool-use` is configured. */
export function hasGuardHook(project: string, env: NodeJS.ProcessEnv): boolean {
  return settingsFiles(project, env).some(fileInstallsHook);
}

function fileInstallsHook(path: string): boolean {
  let settings: unknown;
  try {
    settings = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return false;
  }
  if (typeof settings !== "object" || settings === null) return false;
  const record = settings as Record<string, unknown>;
  if (record.disableAllHooks === true) return false;
  const groups = (record.hooks as Record<string, unknown> | undefined)?.PreToolUse;
  if (!Array.isArray(groups)) return false;
  return groups.some((group) => {
    const hooks = (group as { hooks?: unknown } | null)?.hooks;
    return (
      Array.isArray(hooks) &&
      hooks.some((hook) =>
        String((hook as { command?: unknown } | null)?.command ?? "").includes(HOOK_COMMAND),
      )
    );
  });
}
