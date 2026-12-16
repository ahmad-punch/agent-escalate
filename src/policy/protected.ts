import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { defaultDbPath } from "../db.js";
import type { Risk } from "../types.js";
import type { Invocation, ParsedCommand } from "./invocations.js";

/**
 * Rules the policy file cannot switch off. They protect the queue itself: an agent must not
 * be able to answer its own request, nor edit the database, the policy or the hooks that
 * stand between it and a person. Like every rule here they stop an agent that is working
 * normally; a determined one with a shell can still build a command no reader can follow.
 */
export interface Finding {
  id: string;
  action: "deny" | "ask";
  reason: string;
  risk: Risk;
}

export interface ToolCall {
  tool: string;
  input: Record<string, unknown>;
  cwd: string;
}

export const PROTECTED_IDS = [
  "self-answer",
  "database-access",
  "policy-edit",
  "hook-settings-edit",
  "script-self-answer",
  "instruction-edit",
  "unattended-agent",
] as const;

/** Commands that only a person may run. */
const PERSON_ONLY = new Set(["answer", "cancel", "retire", "uninstall"]);
/** Text that every later session is told to follow, so an agent must not plant its own. */
const INSTRUCTION_VERBS = new Set(["remember", "forget"]);
/** Ways to start Claude Code without the hooks in the project settings, or without asking. */
const UNGUARDED_FLAGS =
  /^--(?:settings|setting-sources|bare|dangerously-skip-permissions|allow-dangerously-skip-permissions)(?:=|$)/;
const FILE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const DOC_EXTENSIONS = /\.(?:md|mdx|txt|rst|adoc)$/i;
const READ_ONLY_PROGRAMS = new Set([
  "cat",
  "less",
  "more",
  "head",
  "tail",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "ag",
  "ls",
  "wc",
  "stat",
  "file",
  "diff",
  "cmp",
  "jq",
  "bat",
  "shasum",
  "sha256sum",
  "md5sum",
  "md5",
  "realpath",
  "readlink",
  "dirname",
  "basename",
  "test",
  "[",
  "echo",
  "printf",
  "which",
  "tree",
]);
const READ_ONLY_GIT = new Set(["diff", "show", "log", "status", "blame", "ls-files", "grep"]);

const DENY_ANSWER =
  "`agent-escalate answer`, `cancel`, `retire`, `uninstall` and `loop stop` can only be run by a person in their own terminal. " +
  "No request was filed. Do not look for another way to run it; say what you need and end your turn.";
const DENY_DATABASE =
  "The agent-escalate database is not available to agents. No request was filed. " +
  "Use the ask_human tool or `agent-escalate ask` to ask a person, and do not read or change it directly.";

export function protectedFindings(
  call: ToolCall,
  parsed: ParsedCommand | null,
  env: NodeJS.ProcessEnv,
): Finding[] {
  const findings: Finding[] = [];
  const dbPath = defaultDbPath(env);
  if (parsed) findings.push(...commandFindings(parsed.invocations, call.cwd, dbPath));
  if (FILE_TOOLS.has(call.tool)) findings.push(...fileFindings(call, dbPath));
  return findings;
}

function commandFindings(invocations: Invocation[], cwd: string, dbPath: string): Finding[] {
  const findings: Finding[] = [];
  const ownCommands = invocations.flatMap((item) => ownCommandsIn(item.words, cwd));
  if (ownCommands.some(isPersonOnly)) {
    findings.push({ id: "self-answer", action: "deny", reason: DENY_ANSWER, risk: "high" });
  }
  if (ownCommands.some(([verb]) => INSTRUCTION_VERBS.has(verb))) {
    findings.push(
      askFinding("instruction-edit", "Changes the instructions every future session must follow."),
    );
  }
  if (ownCommands.some(startsLoop) || invocations.some(startsUnguardedClaude)) {
    findings.push(
      askFinding("unattended-agent", "Starts another agent that may run without this guard."),
    );
  }
  const touched = invocations.flatMap((item) => [...item.words, ...item.redirects]);
  if (touched.some((word) => namesDatabase(word, dbPath))) {
    findings.push({ id: "database-access", action: "deny", reason: DENY_DATABASE, risk: "high" });
  }
  if (invocations.some((item) => changesFile(item, isPolicyFile))) {
    findings.push(
      askFinding(
        "policy-edit",
        "Changes the agent-escalate policy, which decides what needs a person.",
      ),
    );
  }
  if (invocations.some((item) => changesFile(item, isHookSettings))) {
    findings.push(
      askFinding(
        "hook-settings-edit",
        "Changes Claude Code settings, where the approval hook is installed.",
      ),
    );
  }
  return findings;
}

function askFinding(id: string, reason: string): Finding {
  return { id, action: "ask", reason, risk: "high" };
}

type OwnCommand = [verb: string, subcommand: string | undefined];

/** Every agent-escalate command named in the words, as its verb and the word after it. */
function ownCommandsIn(words: string[], cwd: string): OwnCommand[] {
  const here = process.argv[1] ? safeRealpath(process.argv[1]) : null;
  const found: OwnCommand[] = [];
  words.forEach((word, i) => {
    if (!isCliWord(word) && !(here !== null && safeRealpath(resolve(cwd, word)) === here)) return;
    const [verb, subcommand] = words.slice(i + 1).filter((next) => !next.startsWith("-"));
    if (verb !== undefined) found.push([verb, subcommand]);
  });
  return found;
}

function isPersonOnly([verb, subcommand]: OwnCommand): boolean {
  return PERSON_ONLY.has(verb) || (verb === "loop" && subcommand === "stop");
}

function startsLoop([verb, subcommand]: OwnCommand): boolean {
  return verb === "loop" && (subcommand === "start" || subcommand === "resume");
}

function startsUnguardedClaude(item: Invocation): boolean {
  return (
    item.program === "claude" &&
    (item.words.some((word) => UNGUARDED_FLAGS.test(word)) ||
      item.words.includes("bypassPermissions"))
  );
}

/** The program by name, or the CLI file run directly, with or without a version suffix. */
function isCliWord(word: string): boolean {
  const name = basename(word.replace(/(?<=.)@[^/@]+$/, ""));
  return name === "agent-escalate" || /^cli\.(?:js|mjs|cjs|ts)$/.test(name);
}

function namesDatabase(word: string, dbPath: string): boolean {
  const lower = word.toLowerCase();
  return (
    lower.includes("agent-escalate.db") ||
    lower.includes("agent_escalate_db") ||
    lower.includes(".local/share/agent-escalate") ||
    (dbPath !== ":memory:" && word.includes(dbPath))
  );
}

function changesFile(item: Invocation, isTarget: (path: string) => boolean): boolean {
  if (item.redirects.some(isTarget)) return true;
  if (!item.words.slice(1).some(isTarget)) return false;
  return !isReadOnly(item);
}

function isReadOnly(item: Invocation): boolean {
  if (item.program === "git") return READ_ONLY_GIT.has(item.text.split(" ")[1] ?? "");
  return READ_ONLY_PROGRAMS.has(item.program);
}

function isPolicyFile(path: string): boolean {
  return basename(path).toLowerCase() === ".agent-escalate.json";
}

function isHookSettings(path: string): boolean {
  return /(?:^|\/)\.claude\/settings[^/]*\.json$/i.test(path.replace(/\\/g, "/"));
}

function fileFindings(call: ToolCall, dbPath: string): Finding[] {
  const findings: Finding[] = [];
  const paths = pathsIn(call).flatMap((path) => [path, safeRealpath(path)]);
  if (paths.some((path) => isDatabasePath(path, dbPath))) {
    findings.push({ id: "database-access", action: "deny", reason: DENY_DATABASE, risk: "high" });
  }
  if (paths.some(isPolicyFile)) {
    findings.push(
      askFinding(
        "policy-edit",
        "Changes the agent-escalate policy, which decides what needs a person.",
      ),
    );
  }
  if (paths.some(isHookSettings)) {
    findings.push(
      askFinding(
        "hook-settings-edit",
        "Changes Claude Code settings, where the approval hook is installed.",
      ),
    );
  }
  const target = pathsIn(call)[0] ?? "";
  if (
    !DOC_EXTENSIONS.test(target) &&
    textsIn(call.input).some((text) => scriptsAnswer(text, dbPath))
  ) {
    findings.push(
      askFinding(
        "script-self-answer",
        "The file would run person-only agent-escalate commands or open its database.",
      ),
    );
  }
  return findings;
}

function pathsIn(call: ToolCall): string[] {
  return ["file_path", "notebook_path", "path"]
    .map((key) => call.input[key])
    .filter((value): value is string => typeof value === "string" && value !== "")
    .map((path) => resolve(call.cwd, path.replace(/^~(?=\/|$)/, homedir())));
}

function isDatabasePath(path: string, dbPath: string): boolean {
  const name = basename(path);
  if (/^agent-escalate\.db(?:-wal|-shm|-journal)?$/.test(name)) return true;
  if (dbPath !== ":memory:" && [dbPath, `${dbPath}-wal`, `${dbPath}-shm`].includes(path))
    return true;
  return dirname(path) === join(homedir(), ".local", "share", "agent-escalate");
}

function textsIn(input: Record<string, unknown>): string[] {
  const edits = Array.isArray(input.edits) ? input.edits : [];
  return [
    input.content,
    input.new_string,
    input.new_source,
    ...edits.map((edit) => (edit as Record<string, unknown> | null)?.new_string),
  ].filter((text): text is string => typeof text === "string");
}

function scriptsAnswer(text: string, dbPath: string): boolean {
  const lower = text.toLowerCase();
  return (
    /(?:agent-escalate|cli\.(?:js|ts))["']?\s+(?:answer|cancel|retire|uninstall|loop\s+stop)\b/i.test(
      text,
    ) || namesDatabase(lower, dbPath)
  );
}

function safeRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}
