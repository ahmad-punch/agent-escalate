import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { DEFAULT_RULES } from "./defaults.js";
import { type CompiledRule, compileRule, isRegExpSource, type Rule } from "./rules.js";

export const POLICY_FILE = ".agent-escalate.json";

const regexSource = (key: string) =>
  z
    .string()
    .min(1)
    .refine((source) => isRegExpSource(source), {
      message: `"${key}" is not a valid regular expression`,
    });

const ruleSchema = z.strictObject({
  id: z
    .string()
    .regex(
      /^[a-z0-9][a-z0-9-]*$/,
      "must be lowercase letters, digits and dashes, e.g. no-force-push",
    ),
  tool: z.string().min(1),
  match: regexSource("match").optional(),
  unless: regexSource("unless").optional(),
  flags: z
    .string()
    .regex(/^[imsu]*$/, 'may only contain "i", "m", "s" or "u"')
    .optional(),
  scope: z.enum(["segment", "command"]).optional(),
  reason: z.string().min(1),
  risk: z.enum(["low", "medium", "high"]),
});

const fileSchema = z.strictObject({
  rules: z.array(ruleSchema).default([]),
  disable: z.array(z.string()).default([]),
  notify: z.array(z.string().min(1)).min(1).optional(),
});

export interface Policy {
  rules: CompiledRule[];
  notify: string[] | null;
  /** Set when the file could not be used. Everything but read-only tools then needs approval. */
  broken: string | null;
  source: string | null;
}

const FIXES: Readonly<Record<string, string>> = {
  tool: 'Use an exact tool name such as "Bash", or a glob such as "mcp__*__send*".',
  risk: 'Use "low", "medium" or "high".',
  id: 'Use a short name such as "no-force-push".',
  reason: "Write a sentence saying why a person should look at this call.",
  match: "Use a JavaScript regular expression; double every backslash inside JSON.",
  unless: "Use a JavaScript regular expression; double every backslash inside JSON.",
  flags: 'Use some of "i", "m", "s", "u", or remove the key.',
  scope: 'Use "segment" (each command alone) or "command" (the whole line).',
  disable: 'List built-in rule ids as strings, for example ["gh-issue-write"].',
  notify: 'Use a command and its arguments as an array, for example ["notify-send", "agent"].',
  rules: "Use an array of rule objects.",
};

function builtIns(): CompiledRule[] {
  return DEFAULT_RULES.map(compileRule);
}

export function defaultPolicy(): Policy {
  return { rules: builtIns(), notify: null, broken: null, source: null };
}

/** Built-in rule ids, for error messages and for refusing to disable a protected rule. */
export const BUILT_IN_IDS: readonly string[] = DEFAULT_RULES.map((rule) => rule.id);

/**
 * The directory whose policy file applies: the nearest enclosing git checkout, so a file
 * dropped into a subdirectory cannot loosen the rules.
 */
export function policyRoot(cwd: string): string {
  let dir = resolve(cwd);
  for (;;) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return resolve(cwd);
    dir = parent;
  }
}

/** Never throws: a file that cannot be used makes the policy fail closed. */
export function loadPolicy(cwd: string): Policy {
  const path = join(policyRoot(cwd), POLICY_FILE);
  if (!existsSync(path)) return defaultPolicy();
  try {
    if (!statSync(path).isFile()) return brokenPolicy(path, `${path} is not a file.`);
    return parsePolicy(readFileSync(path, "utf8"), path);
  } catch (error) {
    return brokenPolicy(path, `${path} could not be read: ${(error as Error).message}.`);
  }
}

export function parsePolicy(text: string, source: string): Policy {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    const reason = (error as Error).message;
    return brokenPolicy(
      source,
      `${source} is not valid JSON (${reason}). Fix the syntax, or delete the file to use the built-in rules.`,
    );
  }
  const parsed = fileSchema.safeParse(json);
  if (!parsed.success) return brokenPolicy(source, describeIssues(source, parsed.error.issues));
  const problem = checkReferences(parsed.data);
  if (problem) return brokenPolicy(source, `${source}: ${problem}`);
  const disabled = new Set(parsed.data.disable);
  const rules = [...DEFAULT_RULES.filter((rule) => !disabled.has(rule.id)), ...parsed.data.rules];
  return {
    rules: rules.map(compileRule),
    notify: parsed.data.notify ?? null,
    broken: null,
    source,
  };
}

function brokenPolicy(source: string, message: string): Policy {
  return { rules: builtIns(), notify: null, broken: message, source };
}

function checkReferences(file: z.infer<typeof fileSchema>): string | null {
  for (const id of file.disable) {
    if (!BUILT_IN_IDS.includes(id)) {
      return `disable: "${id}" is not a built-in rule. Fix: use one of ${BUILT_IN_IDS.join(", ")}.`;
    }
  }
  const seen = new Set<string>();
  for (const [index, rule] of file.rules.entries()) {
    if (BUILT_IN_IDS.includes(rule.id)) {
      return `rules[${index}].id: "${rule.id}" is a built-in rule. Fix: add "${rule.id}" to "disable" and give your rule a new id.`;
    }
    if (seen.has(rule.id))
      return `rules[${index}].id: "${rule.id}" is used twice. Fix: give each rule its own id.`;
    seen.add(rule.id);
    const problem = invalidFlagCombination(rule);
    if (problem) return `rules[${index}]: ${problem}`;
  }
  return null;
}

function invalidFlagCombination(rule: Rule): string | null {
  if (rule.match !== undefined && !isRegExpSource(rule.match, rule.flags)) {
    return `"match" is not valid with flags "${rule.flags}". Fix: check the pattern.`;
  }
  return null;
}

export function describeIssues(
  source: string,
  issues: z.core.$ZodIssue[],
  fixes: Readonly<Record<string, string>> = FIXES,
  keysHint = "allowed keys are rules, disable and notify (rules take id, tool, match, unless, flags, scope, reason, risk)",
): string {
  const lines = issues.map((issue) => {
    const where =
      issue.path
        .map((part, i) =>
          typeof part === "number" ? `[${part}]` : `${i ? "." : ""}${String(part)}`,
        )
        .join("") || "(top level)";
    const key = [...issue.path].reverse().find((part) => typeof part === "string") as
      | string
      | undefined;
    const fix =
      issue.code === "unrecognized_keys"
        ? `Remove it or fix the spelling; ${keysHint}.`
        : (key && fixes[key]) || "Check the value.";
    return `  ${where}: ${issue.message}. Fix: ${fix}`;
  });
  return `${source} is invalid:\n${lines.join("\n")}`;
}
