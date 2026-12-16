import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Command, type CommandContext, type CommandMap, UsageError } from "../command.js";
import { parseOptions } from "../memory/args.js";
import { type JsonObject, readJsonObject, toJsonText, writeFileAtomic } from "./files.js";
import { addHooks, removeHooks } from "./hooks.js";
import { type Invocation, resolveInvocation, shellCommand } from "./invocation.js";
import { addMcpServer, removeMcpServer, SERVER_NAME } from "./mcp.js";

interface Target {
  path: string;
  next: JsonObject;
  changed: boolean;
}

const INSTALL_USAGE = "agent-escalate install [--user] [--dry-run]";
const UNINSTALL_USAGE = "agent-escalate uninstall [--user]";

const install: Command = {
  summary: "Add the session hooks and the MCP server to Claude Code settings",
  usage: INSTALL_USAGE,
  run(args, context) {
    const { values, positionals } = parseOptions(args, {
      user: { type: "boolean" },
      "dry-run": { type: "boolean" },
    });
    rejectPositionals(positionals);
    const invocation = resolveInvocation(context.env);
    const dryRun = values["dry-run"] === true;
    const settingsPath = values.user
      ? join(claudeConfigDir(context.env), "settings.json")
      : join(projectRoot(context.cwd), ".claude", "settings.json");
    const settings = readJsonObject(settingsPath);
    const targets: Target[] = [planSettings(settingsPath, settings, invocation)];
    const notes: string[] = [];
    if (values.user) {
      notes.push(
        "The MCP server is not added to ~/.claude.json from here. To add it for every project, run:",
        `  claude mcp add --scope user ${SERVER_NAME} -- ${shellCommand(invocation, "mcp")}`,
      );
    } else {
      const mcpPath = join(projectRoot(context.cwd), ".mcp.json");
      const plan = planMcp(mcpPath, invocation);
      targets.push(plan.target);
      if (plan.conflict) {
        notes.push(
          `${mcpPath} already has a different "${SERVER_NAME}" server, so it was left alone.`,
        );
      }
    }
    return apply(targets, dryRun, "install", notes, context);
  },
};

const uninstall: Command = {
  summary: "Remove only the hooks and MCP server that install added",
  usage: UNINSTALL_USAGE,
  run(args, context) {
    const { values, positionals } = parseOptions(args, { user: { type: "boolean" } });
    rejectPositionals(positionals);
    const root = projectRoot(context.cwd);
    const settingsPath = values.user
      ? join(claudeConfigDir(context.env), "settings.json")
      : join(root, ".claude", "settings.json");
    const targets: Target[] = [planSettingsRemoval(settingsPath)];
    const notes: string[] = [];
    if (values.user) {
      notes.push(
        `To remove the MCP server for every project, run:\n  claude mcp remove --scope user ${SERVER_NAME}`,
      );
    } else {
      targets.push(planMcpRemoval(join(root, ".mcp.json")));
    }
    return apply(targets, false, "uninstall", notes, context);
  },
};

export const installCommands: CommandMap = { install, uninstall };

function planSettings(path: string, settings: JsonObject, invocation: Invocation): Target {
  const next = addHooks(settings, invocation);
  return { path, next, changed: toJsonText(next) !== toJsonText(settings) };
}

function planMcp(path: string, invocation: Invocation): { target: Target; conflict: boolean } {
  const config = readJsonObject(path);
  const { config: next, change } = addMcpServer(config, invocation);
  const changed = change === "added" || change === "updated";
  return { target: { path, next, changed }, conflict: change === "conflict" };
}

function planSettingsRemoval(path: string): Target {
  const settings = readJsonObject(path);
  const { settings: next, removed } = removeHooks(settings);
  return { path, next, changed: removed > 0 };
}

function planMcpRemoval(path: string): Target {
  const config = readJsonObject(path);
  const { config: next, removed } = removeMcpServer(config);
  return { path, next, changed: removed };
}

/** Writes every changed file, or with `dryRun` shows what would be written. */
function apply(
  targets: Target[],
  dryRun: boolean,
  verb: "install" | "uninstall",
  notes: string[],
  context: CommandContext,
): number {
  for (const target of targets) {
    if (!target.changed) {
      context.out(`${target.path}: already ${verb === "install" ? "up to date" : "clean"}`);
      continue;
    }
    if (dryRun) {
      context.out(`Would write ${target.path}:\n${toJsonText(target.next)}`);
      continue;
    }
    writeFileAtomic(target.path, toJsonText(target.next));
    context.out(`${target.path}: ${verb === "install" ? "updated" : "cleaned"}`);
  }
  for (const note of notes) context.out(note);
  return 0;
}

function rejectPositionals(positionals: string[]): void {
  if (positionals.length > 0) throw new UsageError(`Unexpected argument "${positionals[0]}".`);
}

function claudeConfigDir(env: NodeJS.ProcessEnv): string {
  return env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude");
}

/** Settings live at the top of a checkout even when the command runs in a subdirectory. */
function projectRoot(cwd: string): string {
  try {
    return execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return cwd;
  }
}
