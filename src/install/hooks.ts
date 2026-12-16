import { isJsonObject, type JsonObject } from "./files.js";
import { type Invocation, shellCommand } from "./invocation.js";

interface HookSpec {
  event: string;
  subcommand: string;
  matcher?: string;
  /** Seconds. Hooks that do work get room for it; the pre-tool hook keeps Claude Code's default. */
  timeout?: number;
}

export const HOOK_SPECS: readonly HookSpec[] = [
  { event: "SessionStart", subcommand: "hook-session-start", timeout: 15 },
  { event: "SessionEnd", subcommand: "hook-session-end", timeout: 15 },
  { event: "PreToolUse", subcommand: "hook-pre-tool-use", matcher: "*" },
];

const OUR_SUBCOMMANDS = HOOK_SPECS.map((spec) => spec.subcommand);

/** A command we wrote, whichever way it was spelled when it was installed. */
export function isOurCommand(command: unknown): boolean {
  if (typeof command !== "string") return false;
  const last = command.trim().split(/\s+/).at(-1) ?? "";
  return OUR_SUBCOMMANDS.includes(last) && /agent-escalate|cli\.js/.test(command);
}

/** Returns a copy of `settings` with our three hooks present exactly once, leaving all else alone. */
export function addHooks(settings: JsonObject, invocation: Invocation): JsonObject {
  const next = structuredClone(settings);
  const hooks = hooksObject(next, true);
  for (const spec of HOOK_SPECS) {
    const groups = eventGroups(hooks, spec.event);
    const command = shellCommand(invocation, spec.subcommand);
    let placed = false;
    for (const group of groups) {
      const entries = hookEntries(group);
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (!isJsonObject(entry) || !isOurCommand(entry.command)) continue;
        if (placed) {
          entries.splice(i--, 1);
          continue;
        }
        entry.command = command;
        if (spec.timeout !== undefined) entry.timeout = spec.timeout;
        placed = true;
      }
    }
    pruneEmptyGroups(groups);
    if (!placed) groups.push(newGroup(spec, command));
  }
  return next;
}

/** Returns a copy of `settings` without our hooks, and how many were removed. */
export function removeHooks(settings: JsonObject): { settings: JsonObject; removed: number } {
  const next = structuredClone(settings);
  const hooks = hooksObject(next, false);
  let removed = 0;
  if (!hooks) return { settings: next, removed };
  for (const spec of HOOK_SPECS) {
    const groups = hooks[spec.event];
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      const entries = hookEntries(group);
      for (let i = 0; i < entries.length; i++) {
        if (isJsonObject(entries[i]) && isOurCommand((entries[i] as JsonObject).command)) {
          entries.splice(i--, 1);
          removed += 1;
        }
      }
    }
    pruneEmptyGroups(groups);
    if (groups.length === 0) delete hooks[spec.event];
  }
  if (Object.keys(hooks).length === 0) delete next.hooks;
  return { settings: next, removed };
}

function newGroup(spec: HookSpec, command: string): JsonObject {
  const entry: JsonObject = { type: "command", command };
  if (spec.timeout !== undefined) entry.timeout = spec.timeout;
  return spec.matcher === undefined
    ? { hooks: [entry] }
    : { matcher: spec.matcher, hooks: [entry] };
}

function hooksObject(settings: JsonObject, create: true): JsonObject;
function hooksObject(settings: JsonObject, create: false): JsonObject | null;
function hooksObject(settings: JsonObject, create: boolean): JsonObject | null {
  const hooks = settings.hooks;
  if (hooks === undefined) {
    if (!create) return null;
    const fresh: JsonObject = {};
    settings.hooks = fresh;
    return fresh;
  }
  if (!isJsonObject(hooks))
    throw new Error('"hooks" in the settings file is not an object, so it was left alone.');
  return hooks;
}

function eventGroups(hooks: JsonObject, event: string): unknown[] {
  const groups = hooks[event];
  if (groups === undefined) {
    const fresh: unknown[] = [];
    hooks[event] = fresh;
    return fresh;
  }
  if (!Array.isArray(groups))
    throw new Error(`"hooks.${event}" in the settings file is not a list, so it was left alone.`);
  return groups;
}

/** The hook list inside a matcher group; a group of any other shape counts as empty and is kept. */
function hookEntries(group: unknown): unknown[] {
  return isJsonObject(group) && Array.isArray(group.hooks) ? group.hooks : [];
}

/** Drops matcher groups that only existed to hold one of our entries. */
function pruneEmptyGroups(groups: unknown[]): void {
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i];
    if (isJsonObject(group) && Array.isArray(group.hooks) && group.hooks.length === 0)
      groups.splice(i--, 1);
  }
}
