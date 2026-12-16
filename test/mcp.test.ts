import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { beforeEach, describe, expect, it } from "vitest";
import { type Db, openDb } from "../src/db.js";
import { createMcpServer } from "../src/mcp.js";
import { answerEscalation, getEscalation, listDecisions, requestAction } from "../src/queue.js";
import { buildCli } from "./build.js";

const now = new Date("2026-12-16T10:00:00.000Z");
let db: Db;

async function connect(project = "/work/app", loopRunId: number | null = null): Promise<Client> {
  const server = createMcpServer({ db, project, loopRunId, now: () => now });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const content = result.content as Array<{ type: string; text: string }>;
  return { text: content.map((part) => part.text).join("\n"), isError: result.isError === true };
}

beforeEach(() => {
  db = openDb(":memory:");
});

describe("agent-escalate MCP server", () => {
  it("offers ask, check and list tools, and no way to answer", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "ask_human",
      "check_request",
      "list_decisions",
    ]);
    const ask = tools.find((tool) => tool.name === "ask_human");
    expect(ask?.description).toContain("end your turn");
    expect(ask?.description).toContain("recommend");
    expect(Object.keys(ask?.inputSchema.properties ?? {})).toEqual([
      "question",
      "options",
      "recommended",
      "risk",
      "context",
    ]);
  });

  it("files a question, tells the agent to wait, and does not file it twice", async () => {
    const client = await connect("/work/app", null);
    const args = {
      question: "Which database?",
      options: ["postgres", "sqlite"],
      recommended: "postgres",
      risk: "high",
      context: "new service",
    };
    const first = await call(client, "ask_human", args);
    expect(first.text).toContain("Request #1 is waiting for a person");
    expect(first.text).toContain("end your turn");
    await call(client, "ask_human", args);
    expect(db.prepare("SELECT count(*) AS n FROM escalations").get()).toEqual({ n: 1 });
    expect(getEscalation(db, 1)).toMatchObject({
      project: "/work/app",
      kind: "question",
      options: ["postgres", "sqlite"],
      recommended: "postgres",
      risk: "high",
      context: "new service",
      status: "open",
    });
  });

  it("reports the answer through check_request, and the answer cannot be set by the agent", async () => {
    const client = await connect();
    await call(client, "ask_human", {
      question: "Which database?",
      options: ["postgres", "sqlite"],
    });
    expect((await call(client, "check_request", { id: 1 })).text).toContain("still waiting");
    answerEscalation(db, 1, { answer: "sqlite", note: "simple", remember: true }, now);
    expect((await call(client, "check_request", { id: 1 })).text).toBe(
      "Request #1 was answered: sqlite (note: simple)",
    );
    expect((await call(client, "ask_human", { question: "which database" })).text).toContain(
      "already decided this: sqlite",
    );
    expect((await call(client, "answer_request", { id: 1, answer: "x" })).isError).toBe(true);
  });

  it("explains approvals and refusals of a guarded call", async () => {
    const client = await connect();
    const base = {
      project: "/work/app",
      sessionId: null,
      loopRunId: null,
      tool: "Bash",
      preview: "p",
      reason: "r",
      risk: "high" as const,
    };
    requestAction(db, { ...base, hash: "a" }, now);
    requestAction(db, { ...base, hash: "b" }, now);
    answerEscalation(db, 1, { answer: "approve", note: null, remember: true }, now);
    answerEscalation(db, 2, { answer: "deny", note: "no", remember: true }, now);
    expect((await call(client, "check_request", { id: 1 })).text).toContain(
      "Retry the exact same call once",
    );
    expect((await call(client, "check_request", { id: 2 })).text).toContain(
      "do not look for another way",
    );
  });

  it("only sees its own project", async () => {
    const mine = await connect("/work/app");
    const theirs = await connect("/work/other");
    await call(theirs, "ask_human", { question: "Secret plan?" });
    const lookup = await call(mine, "check_request", { id: 1 });
    expect(lookup.isError).toBe(true);
    expect(lookup.text).toContain("no request #1 in this project");
    await call(theirs, "ask_human", { question: "Other?" });
    answerEscalation(db, 2, { answer: "yes", note: null, remember: true }, now);
    expect((await call(mine, "list_decisions")).text).toBe(
      "No decisions have been recorded for this project.",
    );
    expect((await call(theirs, "list_decisions")).text).toBe("- Other? -> yes");
  });

  it("lists this project's decisions", async () => {
    const client = await connect();
    await call(client, "ask_human", { question: "Use tabs?" });
    answerEscalation(db, 1, { answer: "no", note: "spaces", remember: true }, now);
    expect(listDecisions(db, "/work/app")).toHaveLength(1);
    expect((await call(client, "list_decisions")).text).toBe("- Use tabs? -> no (note: spaces)");
  });

  it("leaves high-risk decisions out, since they must be asked again", async () => {
    const client = await connect();
    await call(client, "ask_human", { question: "Drop prod?", risk: "high" });
    answerEscalation(db, 1, { answer: "yes", note: null, remember: true }, now);
    expect((await call(client, "list_decisions")).text).toContain("No decisions");
  });

  it("redacts secrets before storing", async () => {
    const client = await connect();
    const key = `sk-${"q".repeat(30)}`;
    await call(client, "ask_human", {
      question: `Rotate ${key}?`,
      options: [`use ${key}`],
      recommended: key,
      context: `password=hunter2hunter2 and ${key}`,
    });
    const stored = getEscalation(db, 1);
    expect(JSON.stringify(stored)).not.toContain("qqqqqqqq");
    expect(JSON.stringify(stored)).not.toContain("hunter2hunter2");
  });

  it("records the loop run it belongs to", async () => {
    db.exec(
      "INSERT INTO loop_runs (id, name, project, directory, config_path, status, started_at, updated_at) VALUES (4, 'n', '/work/app', '/work/app', 'c', 'running', 'x', 'x')",
    );
    const client = await connect("/work/app", 4);
    await call(client, "ask_human", { question: "In a loop?" });
    expect(getEscalation(db, 1)?.loopRunId).toBe(4);
  });

  it("rejects malformed input", async () => {
    const client = await connect();
    expect((await call(client, "ask_human", { question: "" })).isError).toBe(true);
    expect((await call(client, "ask_human", { question: "q", risk: "extreme" })).isError).toBe(
      true,
    );
    expect((await call(client, "check_request", { id: "one" })).isError).toBe(true);
  });
});

describe("mcp over stdio", () => {
  it("answers a client and exits cleanly when the client goes away", () => {
    const messages = [
      {
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "t", version: "1" },
        },
      },
      { method: "notifications/initialized" },
      { id: 2, method: "tools/list" },
    ];
    const dir = mkdtempSync(join(tmpdir(), "agent-escalate-"));
    const result = spawnSync(process.execPath, [buildCli(), "mcp"], {
      cwd: dir,
      env: { PATH: process.env.PATH, AGENT_ESCALATE_DB: join(dir, "queue.db") },
      input: messages.map((item) => `${JSON.stringify({ jsonrpc: "2.0", ...item })}\n`).join(""),
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(result.stdout).toContain("ask_human");
    expect(result).toMatchObject({ status: 0, stderr: "" });
  });
});
