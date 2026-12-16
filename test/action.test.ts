import { describe, expect, it } from "vitest";
import { actionHash, buildPreview, canonicalJson, PREVIEW_LIMIT } from "../src/policy/action.js";

describe("canonicalJson", () => {
  it("sorts keys at every depth and drops undefined", () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { y: 1, x: 2 }], c: undefined } })).toBe(
      '{"a":{"d":[3,{"x":2,"y":1}]},"b":1}',
    );
  });
});

describe("actionHash", () => {
  const hash = (input: Record<string, unknown>, cwd = "/w", tool = "Bash") =>
    actionHash(tool, input, cwd);

  it("does not depend on key order", () => {
    expect(hash({ command: "git push", run_in_background: false })).toBe(
      hash({ run_in_background: false, command: "git push" }),
    );
  });

  it("ignores the Bash description and timeout", () => {
    expect(hash({ command: "git push", description: "Push", timeout: 5000 })).toBe(
      hash({ command: "git push" }),
    );
  });

  it("changes with anything that changes what happens", () => {
    const base = hash({ command: "git push" });
    expect(hash({ command: "git push origin" })).not.toBe(base);
    expect(hash({ command: "git push " })).not.toBe(base);
    expect(hash({ command: "git push", run_in_background: true })).not.toBe(base);
    expect(hash({ command: "git push" }, "/other")).not.toBe(base);
    expect(hash({ command: "git push" }, "/w", "Other")).not.toBe(base);
  });

  it("keeps description and timeout for other tools", () => {
    const input = { description: "a" };
    expect(hash(input, "/w", "Edit")).not.toBe(hash({ description: "b" }, "/w", "Edit"));
  });

  it("is a stable sha256", () => {
    expect(hash({ command: "git push" })).toBe(hash({ command: "git push" }));
    expect(hash({ command: "git push" })).toMatch(/^[0-9a-f]{64}$/);
  });

  it("does not let tool and input blur together", () => {
    expect(actionHash("Ba", { command: "sh" }, "/w")).not.toBe(
      actionHash("B", { command: "ash" }, "/w"),
    );
  });
});

describe("buildPreview", () => {
  it("shows a short command unchanged", () => {
    expect(buildPreview("Bash", { command: "git push origin main" })).toBe("git push origin main");
  });

  it("shows other tools as JSON", () => {
    expect(buildPreview("Write", { file_path: "a", content: "b" })).toBe(
      '{"content":"b","file_path":"a"}',
    );
  });

  it("hides secrets and says so", () => {
    const preview = buildPreview("Bash", {
      command: "curl -H 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz' x",
    });
    expect(preview).not.toContain("abcdefghijklmnop");
    expect(preview).toContain("[redacted]");
    expect(preview).toContain("secrets were hidden");
  });

  it("caps long text, says how much was left out and still covers the whole call", () => {
    const command = `echo ${"a".repeat(5000)}`;
    const preview = buildPreview("Bash", { command });
    expect(preview.startsWith(command.slice(0, PREVIEW_LIMIT))).toBe(true);
    expect(preview).toContain(`first ${PREVIEW_LIMIT} of ${command.length} characters`);
    expect(preview).toContain("approving allows the whole call");
  });

  it("redacts before cutting, so a secret straddling the limit does not leak", () => {
    const token = `sk-${"x".repeat(40)}`;
    const command = `${"a".repeat(PREVIEW_LIMIT - 10)} ${token}`;
    expect(buildPreview("Bash", { command })).not.toContain("sk-xxxxxxxx");
  });
});
