import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BUILT_IN_IDS,
  type defaultPolicy,
  loadPolicy,
  POLICY_FILE,
  parsePolicy,
  policyRoot,
} from "../src/policy/config.js";
import { evaluate } from "../src/policy/index.js";
import { PROTECTED_IDS } from "../src/policy/protected.js";

const decide = (policy: ReturnType<typeof defaultPolicy>, command: string, tool = "Bash") =>
  evaluate(policy, { tool, input: { command }, cwd: "/w" }, {});
const parse = (json: unknown) => parsePolicy(JSON.stringify(json), "policy.json");
const tempDir = () => realpathSync(mkdtempSync(join(tmpdir(), "ae-policy-")));

describe("policy file", () => {
  it("uses the built-in rules when there is no file", () => {
    const dir = tempDir();
    const policy = loadPolicy(dir);
    expect(policy.broken).toBeNull();
    expect(policy.source).toBeNull();
    expect(decide(policy, "git push").kind).toBe("ask");
  });

  it("adds a rule for a Bash command", () => {
    const policy = parse({
      rules: [
        {
          id: "no-make-deploy",
          tool: "Bash",
          match: "^make deploy\\b",
          reason: "Ships it.",
          risk: "medium",
        },
      ],
    });
    expect(policy.broken).toBeNull();
    expect(decide(policy, "make deploy prod")).toMatchObject({
      kind: "ask",
      ids: ["no-make-deploy"],
      risk: "medium",
    });
    expect(decide(policy, "make test").kind).toBe("pass");
  });

  it("matches other tools against their JSON input and honours globs", () => {
    const policy = parse({
      rules: [
        {
          id: "prod-writes",
          tool: "Write",
          match: "/prod/",
          reason: "Production file.",
          risk: "high",
        },
        { id: "any-linear", tool: "mcp__linear__*", reason: "Touches Linear.", risk: "low" },
      ],
    });
    const call = (tool: string, input: Record<string, unknown>) =>
      evaluate(policy, { tool, input, cwd: "/w" }, {});
    expect(call("Write", { file_path: "/srv/prod/app.conf", content: "x" })).toMatchObject({
      ids: ["prod-writes"],
    });
    expect(call("Write", { file_path: "/srv/dev/app.conf", content: "x" }).kind).toBe("pass");
    expect(call("mcp__linear__list_issues", {})).toMatchObject({ ids: ["any-linear"] });
    expect(call("mcp__jira__list_issues", {}).kind).toBe("pass");
  });

  it("lets a rule excuse part of what it matches, and use flags", () => {
    const policy = parse({
      rules: [
        {
          id: "no-curl-prod",
          tool: "Bash",
          match: "CURL .*prod",
          unless: "staging",
          flags: "i",
          reason: "Prod.",
          risk: "high",
        },
      ],
    });
    expect(decide(policy, "curl https://prod.example.com").kind).toBe("ask");
    expect(decide(policy, "curl https://prod-staging.example.com").kind).toBe("pass");
  });

  it("disables built-in rules by id", () => {
    const policy = parse({ disable: ["git-push", "gh-issue-write"] });
    expect(decide(policy, "git push").kind).toBe("pass");
    expect(decide(policy, "gh issue comment 1").kind).toBe("pass");
    expect(decide(policy, "npm publish").kind).toBe("ask");
  });

  it("carries the notifier", () => {
    expect(parse({ notify: ["notify-send", "agent"] }).notify).toEqual(["notify-send", "agent"]);
  });

  it("finds the file at the root of the checkout, not in a subdirectory", () => {
    const root = tempDir();
    mkdirSync(join(root, ".git"));
    mkdirSync(join(root, "packages", "a"), { recursive: true });
    writeFileSync(join(root, POLICY_FILE), JSON.stringify({ disable: ["git-push"] }));
    writeFileSync(
      join(root, "packages", "a", POLICY_FILE),
      JSON.stringify({ disable: ["rm-recursive"] }),
    );
    expect(policyRoot(join(root, "packages", "a"))).toBe(root);
    const policy = loadPolicy(join(root, "packages", "a"));
    expect(decide(policy, "git push").kind).toBe("pass");
    expect(decide(policy, "rm -rf src").kind).toBe("ask");
  });
});

describe("a broken policy file fails closed", () => {
  const broken = [
    ["is not JSON", "{ rules: ["],
    ["has an unknown key", JSON.stringify({ rulez: [] })],
    [
      "has a rule with a bad risk",
      JSON.stringify({ rules: [{ id: "a", tool: "Bash", reason: "r", risk: "severe" }] }),
    ],
    [
      "has a rule with a bad regex",
      JSON.stringify({ rules: [{ id: "a", tool: "Bash", match: "(", reason: "r", risk: "low" }] }),
    ],
    ["disables an unknown rule", JSON.stringify({ disable: ["nope"] })],
    [
      "reuses a built-in id",
      JSON.stringify({ rules: [{ id: "git-push", tool: "Bash", reason: "r", risk: "low" }] }),
    ],
    ["disables a protected rule", JSON.stringify({ disable: ["self-answer"] })],
    ["has an array at the top", "[]"],
  ] as const;

  it.each(broken)("when the file %s", (_name, text) => {
    const policy = parsePolicy(text, "p.json");
    expect(policy.broken).toMatch(/p\.json/);
    for (const command of ["ls", "git status", "echo hi", "npm test"]) {
      expect(decide(policy, command)).toMatchObject({ kind: "ask", ids: ["policy-broken"] });
    }
    expect(decide(policy, "ls", "Edit")).toMatchObject({ kind: "ask" });
    expect(decide(policy, "ls", "mcp__x__anything")).toMatchObject({ kind: "ask" });
    for (const readOnly of [
      "Read",
      "Grep",
      "Glob",
      "WebSearch",
      "mcp__agent-escalate__ask_human",
    ]) {
      expect(decide(policy, "ls", readOnly).kind).toBe("pass");
    }
  });

  it("still denies the protected commands", () => {
    const policy = parsePolicy("nonsense", "p.json");
    expect(decide(policy, "agent-escalate answer 1 approve").kind).toBe("deny");
  });

  it("is broken when the path is a directory", () => {
    const root = tempDir();
    mkdirSync(join(root, POLICY_FILE));
    expect(loadPolicy(root).broken).toMatch(/not a file/);
  });

  it("explains the key and the fix", () => {
    const text = JSON.stringify({
      rules: [{ id: "a", tool: "Bash", match: "(", reason: "r", risk: "severe", extra: 1 }],
    });
    const message = parsePolicy(text, "p.json").broken as string;
    expect(message).toContain("rules[0].risk");
    expect(message).toContain('Use "low", "medium" or "high"');
    expect(message).toContain("rules[0].match");
    expect(message).toContain("regular expression");
    expect(message).toContain("Unrecognized key");
    expect(parsePolicy("{ nope", "p.json").broken).toContain("not valid JSON");
    expect(parse({ disable: ["x"] }).broken).toContain("disable");
    expect(parse({ disable: ["self-answer"] }).broken).toContain(BUILT_IN_IDS[0]);
  });

  it("cannot be turned off through the file: protected ids are not built-ins", () => {
    for (const id of PROTECTED_IDS) expect(BUILT_IN_IDS).not.toContain(id);
    expect(parse({ disable: ["self-answer"] }).broken).not.toBeNull();
  });
});
