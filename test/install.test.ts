import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { addHooks, isOurCommand, removeHooks } from "../src/install/hooks.js";
import { resolveInvocation, shellQuote } from "../src/install/invocation.js";
import { main } from "../src/main.js";
import { type TestContext, testContext } from "./helpers.js";
import { tempDir } from "./transcripts.js";

const BARE = { command: "agent-escalate", prefix: [] };

function setup(settings?: unknown, mcp?: unknown) {
  const project = tempDir();
  const bin = tempDir();
  const config = tempDir();
  writeFileSync(join(bin, "agent-escalate"), "#!/bin/sh\n");
  chmodSync(join(bin, "agent-escalate"), 0o755);
  const context = testContext({ cwd: project, env: { PATH: bin, CLAUDE_CONFIG_DIR: config } });
  const settingsPath = join(project, ".claude", "settings.json");
  const mcpPath = join(project, ".mcp.json");
  if (settings !== undefined) {
    mkdirSync(join(project, ".claude"), { recursive: true });
    writeFileSync(settingsPath, typeof settings === "string" ? settings : JSON.stringify(settings));
  }
  if (mcp !== undefined)
    writeFileSync(mcpPath, typeof mcp === "string" ? mcp : JSON.stringify(mcp));
  return { project, config, context, settingsPath, mcpPath };
}

const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const run = (context: TestContext, ...argv: string[]) => main(argv, context);

describe("install", () => {
  it("writes the three hooks and the MCP server into a bare project", async () => {
    const { context, settingsPath, mcpPath } = setup();
    expect(await run(context, "install")).toBe(0);
    const settings = read(settingsPath);
    expect(settings.hooks.SessionStart).toEqual([
      { hooks: [{ type: "command", command: "agent-escalate hook-session-start", timeout: 15 }] },
    ]);
    expect(settings.hooks.SessionEnd[0].hooks[0].command).toBe("agent-escalate hook-session-end");
    expect(settings.hooks.PreToolUse).toEqual([
      { matcher: "*", hooks: [{ type: "command", command: "agent-escalate hook-pre-tool-use" }] },
    ]);
    expect(read(mcpPath)).toEqual({
      mcpServers: { "agent-escalate": { command: "agent-escalate", args: ["mcp"] } },
    });
  });

  it("preserves everything else and is idempotent", async () => {
    const existing = {
      model: "opus",
      permissions: { allow: ["Bash(ls:*)"] },
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "./audit.sh" }] }],
        Stop: [{ hooks: [{ type: "command", command: "say done" }] }],
      },
    };
    const { context, settingsPath, mcpPath } = setup(existing, {
      mcpServers: { other: { command: "other", args: [] } },
      extra: true,
    });
    await run(context, "install");
    const once = readFileSync(settingsPath, "utf8");
    const onceMcp = readFileSync(mcpPath, "utf8");
    const settings = JSON.parse(once);
    expect(settings.model).toBe("opus");
    expect(settings.permissions).toEqual(existing.permissions);
    expect(settings.hooks.Stop).toEqual(existing.hooks.Stop);
    expect(settings.hooks.PreToolUse).toHaveLength(2);
    expect(settings.hooks.PreToolUse[0]).toEqual(existing.hooks.PreToolUse[0]);
    expect(JSON.parse(onceMcp).mcpServers.other).toEqual({ command: "other", args: [] });
    expect(JSON.parse(onceMcp).extra).toBe(true);

    context.output.length = 0;
    await run(context, "install");
    expect(readFileSync(settingsPath, "utf8")).toBe(once);
    expect(readFileSync(mcpPath, "utf8")).toBe(onceMcp);
    expect(context.output.every((line) => line.includes("already up to date"))).toBe(true);
  });

  it("updates its own entry when the path changes instead of adding a second", () => {
    const first = addHooks(
      {},
      { command: "/old/node", prefix: ["/old/agent-escalate/dist/cli.js"] },
    );
    const second = addHooks(first, BARE);
    expect(JSON.stringify(second).match(/hook-session-start/g)).toHaveLength(1);
    expect((second.hooks as Record<string, unknown[]>).SessionStart).toHaveLength(1);
  });

  it("refuses invalid JSON without changing any file", async () => {
    const { context, settingsPath, mcpPath } = setup("{ nope", { mcpServers: {} });
    const before = readFileSync(mcpPath, "utf8");
    expect(await run(context, "install")).toBe(2);
    expect(context.errors.join("\n")).toMatch(/is not valid JSON.*Nothing was changed/);
    expect(readFileSync(settingsPath, "utf8")).toBe("{ nope");
    expect(readFileSync(mcpPath, "utf8")).toBe(before);
  });

  it("refuses a bad .mcp.json before touching settings", async () => {
    const { context, settingsPath } = setup(undefined, "[1]");
    expect(await run(context, "install")).toBe(2);
    expect(existsSync(settingsPath)).toBe(false);
  });

  it("refuses a hooks value of the wrong shape", async () => {
    const { context, settingsPath } = setup({ hooks: [] });
    expect(await run(context, "install")).toBe(2);
    expect(context.errors.join("\n")).toContain('"hooks"');
    expect(read(settingsPath)).toEqual({ hooks: [] });
  });

  it("leaves a different agent-escalate MCP entry alone and says so", async () => {
    const custom = { mcpServers: { "agent-escalate": { command: "docker", args: ["run", "x"] } } };
    const { context, mcpPath } = setup(undefined, custom);
    expect(await run(context, "install")).toBe(0);
    expect(read(mcpPath)).toEqual(custom);
    expect(context.output.join("\n")).toContain("left alone");
  });

  it("--dry-run writes nothing and shows the result", async () => {
    const { context, project } = setup();
    expect(await run(context, "install", "--dry-run")).toBe(0);
    expect(existsSync(join(project, ".claude"))).toBe(false);
    expect(existsSync(join(project, ".mcp.json"))).toBe(false);
    expect(context.output.join("\n")).toContain("hook-session-start");
    expect(context.output.join("\n")).toContain("Would write");
  });

  it("leaves no temporary files behind", async () => {
    const { context, project } = setup();
    await run(context, "install");
    expect(readdirSync(join(project, ".claude"))).toEqual(["settings.json"]);
  });

  it("--user edits user settings and prints the claude command instead of touching ~/.claude.json", async () => {
    const { context, config, project } = setup();
    expect(await run(context, "install", "--user")).toBe(0);
    expect(read(join(config, "settings.json")).hooks.SessionEnd).toBeDefined();
    expect(existsSync(join(project, ".mcp.json"))).toBe(false);
    expect(context.output.join("\n")).toContain(
      "claude mcp add --scope user agent-escalate -- agent-escalate mcp",
    );
  });

  it("uses this node and script when agent-escalate is not on PATH", async () => {
    const project = tempDir();
    const context = testContext({ cwd: project, env: { PATH: "" } });
    await run(context, "install");
    const command: string = read(join(project, ".claude", "settings.json")).hooks.SessionStart[0]
      .hooks[0].command;
    expect(command.startsWith(shellQuote(process.execPath))).toBe(true);
    expect(command.endsWith(" hook-session-start")).toBe(true);
    const mcp = read(join(project, ".mcp.json")).mcpServers["agent-escalate"];
    expect(mcp.command).toBe(process.execPath);
    expect(mcp.args.at(-1)).toBe("mcp");
    expect(mcp.args).toHaveLength(2);
  });

  it("rejects unknown flags", async () => {
    const context = testContext();
    expect(await run(context, "install", "--global")).toBe(2);
    expect(await run(context, "uninstall", "stray")).toBe(2);
  });
});

describe("uninstall", () => {
  it("removes only its own entries and keeps the rest", async () => {
    const existing = {
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "./audit.sh" }] }],
      },
      env: { A: "1" },
    };
    const { context, settingsPath, mcpPath } = setup(existing, {
      mcpServers: { other: { command: "other", args: [] } },
    });
    await run(context, "install");
    expect(await run(context, "uninstall")).toBe(0);
    expect(read(settingsPath)).toEqual(existing);
    expect(read(mcpPath)).toEqual({ mcpServers: { other: { command: "other", args: [] } } });
  });

  it("drops the hooks and mcpServers keys it emptied", async () => {
    const { context, settingsPath, mcpPath } = setup();
    await run(context, "install");
    await run(context, "uninstall");
    expect(read(settingsPath)).toEqual({});
    expect(read(mcpPath)).toEqual({});
  });

  it("does nothing, creates nothing and does not fail when nothing is installed", async () => {
    const { context, project } = setup();
    expect(await run(context, "uninstall")).toBe(0);
    expect(existsSync(join(project, ".claude"))).toBe(false);
  });

  it("leaves a custom agent-escalate MCP entry that is not ours", async () => {
    const custom = { mcpServers: { "agent-escalate": { command: "docker", args: ["run", "x"] } } };
    const { context, mcpPath } = setup(undefined, custom);
    await run(context, "uninstall");
    expect(read(mcpPath)).toEqual(custom);
  });

  it("--user prints the claude mcp remove command", async () => {
    const { context } = setup();
    await run(context, "install", "--user");
    context.output.length = 0;
    await run(context, "uninstall", "--user");
    expect(context.output.join("\n")).toContain("claude mcp remove --scope user agent-escalate");
  });

  it("refuses invalid JSON", async () => {
    const { context } = setup("oops");
    expect(await run(context, "uninstall")).toBe(2);
  });
});

describe("hook matching", () => {
  it("recognises our commands in either spelling and nothing else", () => {
    expect(isOurCommand("agent-escalate hook-session-start")).toBe(true);
    expect(isOurCommand("'/usr/bin/node' '/x/agent-escalate/dist/cli.js' hook-pre-tool-use")).toBe(
      true,
    );
    expect(isOurCommand("./audit.sh hook-session-start")).toBe(false);
    expect(isOurCommand("agent-escalate loop")).toBe(false);
    expect(isOurCommand(undefined)).toBe(false);
  });

  it("keeps a foreign hook that shares a group with ours", () => {
    const settings = {
      hooks: {
        SessionStart: [
          {
            hooks: [
              { type: "command", command: "echo hi" },
              { type: "command", command: "agent-escalate hook-session-start" },
            ],
          },
        ],
      },
    };
    const { settings: after, removed } = removeHooks(settings);
    expect(removed).toBe(1);
    expect(after).toEqual({
      hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo hi" }] }] },
    });
  });

  it("quotes paths with spaces and quotes for the shell", () => {
    expect(shellQuote("/Users/a b/it's")).toBe("'/Users/a b/it'\\''s'");
    expect(shellQuote("/usr/bin/node")).toBe("/usr/bin/node");
    expect(resolveInvocation({ PATH: "" }, "/x/cli.js")).toEqual({
      command: process.execPath,
      prefix: ["/x/cli.js"],
    });
  });
});
