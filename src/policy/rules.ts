import type { Risk } from "../types.js";

/**
 * A guarded call. `tool` is an exact tool name or a glob with `*`. `match` is a regular
 * expression tested against each command in a Bash call (after env prefixes, wrappers and
 * `sh -c` are peeled off and spaces are collapsed), or against the JSON input of any other
 * tool. `unless` is a regular expression that excuses a match.
 */
export interface Rule {
  id: string;
  tool: string;
  match?: string | undefined;
  unless?: string | undefined;
  /** Regular expression flags: any of `i`, `m`, `s`, `u`. */
  flags?: string | undefined;
  /** `command` tests the whole line at once, for patterns that span a pipe. */
  scope?: "segment" | "command" | undefined;
  reason: string;
  risk: Risk;
}

export interface CompiledRule {
  rule: Rule;
  tool: RegExp;
  match: RegExp | null;
  unless: RegExp | null;
}

export function compileRule(rule: Rule): CompiledRule {
  const flags = rule.flags ?? "";
  return {
    rule,
    tool: globToRegExp(rule.tool),
    match: rule.match === undefined ? null : new RegExp(rule.match, flags),
    unless: rule.unless === undefined ? null : new RegExp(rule.unless, flags),
  };
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${escaped}$`);
}

export function isRegExpSource(source: string, flags = ""): boolean {
  try {
    new RegExp(source, flags);
    return true;
  } catch {
    return false;
  }
}

export const RISK_ORDER: Readonly<Record<Risk, number>> = { low: 0, medium: 1, high: 2 };
