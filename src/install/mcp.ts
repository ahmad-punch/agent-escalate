import { isJsonObject, type JsonObject } from "./files.js";
import type { Invocation } from "./invocation.js";

export const SERVER_NAME = "agent-escalate";

export type McpChange = "added" | "updated" | "unchanged" | "conflict";

export function serverEntry(invocation: Invocation): JsonObject {
  return { command: invocation.command, args: [...invocation.prefix, "mcp"] };
}

/** An entry we wrote: it launches this program's `mcp` command. */
function isOurServer(entry: unknown): boolean {
  if (!isJsonObject(entry) || typeof entry.command !== "string" || !Array.isArray(entry.args))
    return false;
  const launchesUs =
    entry.command === SERVER_NAME ||
    entry.args.some((arg) => typeof arg === "string" && /agent-escalate|cli\.js/.test(arg));
  return launchesUs && entry.args.at(-1) === "mcp";
}

export function addMcpServer(
  config: JsonObject,
  invocation: Invocation,
): { config: JsonObject; change: McpChange } {
  const next = structuredClone(config);
  const servers = serversObject(next, true);
  const current = servers[SERVER_NAME];
  const wanted = serverEntry(invocation);
  if (current !== undefined && !isOurServer(current)) return { config, change: "conflict" };
  if (current !== undefined && JSON.stringify(current) === JSON.stringify(wanted)) {
    return { config, change: "unchanged" };
  }
  servers[SERVER_NAME] = wanted;
  return { config: next, change: current === undefined ? "added" : "updated" };
}

export function removeMcpServer(config: JsonObject): { config: JsonObject; removed: boolean } {
  const next = structuredClone(config);
  const servers = serversObject(next, false);
  if (!servers || !isOurServer(servers[SERVER_NAME])) return { config, removed: false };
  delete servers[SERVER_NAME];
  if (Object.keys(servers).length === 0) delete next.mcpServers;
  return { config: next, removed: true };
}

function serversObject(config: JsonObject, create: true): JsonObject;
function serversObject(config: JsonObject, create: false): JsonObject | null;
function serversObject(config: JsonObject, create: boolean): JsonObject | null {
  const servers = config.mcpServers;
  if (servers === undefined) {
    if (!create) return null;
    const fresh: JsonObject = {};
    config.mcpServers = fresh;
    return fresh;
  }
  if (!isJsonObject(servers))
    throw new Error('"mcpServers" in .mcp.json is not an object, so it was left alone.');
  return servers;
}
