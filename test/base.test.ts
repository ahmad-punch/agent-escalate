import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDb, transaction } from "../src/db.js";
import { main } from "../src/main.js";
import { projectFor } from "../src/project.js";
import { redact } from "../src/redact.js";
import { testContext } from "./helpers.js";

const tempDir = () => realpathSync(mkdtempSync(join(tmpdir(), "agent-escalate-")));

describe("openDb", () => {
  it("creates a private file and reopens it without migrating again", () => {
    const path = join(tempDir(), "nested", "data.db");
    openDb(path).close();
    const db = openDb(path);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(db.prepare("SELECT count(*) AS n FROM escalations").get()).toEqual({ n: 0 });
    db.close();
  });

  it("refuses a database from a newer version", () => {
    const path = join(tempDir(), "data.db");
    const db = openDb(path);
    db.exec("PRAGMA user_version = 999");
    db.close();
    expect(() => openDb(path)).toThrow(/newer agent-escalate/);
  });

  it("rolls back a failed transaction", () => {
    const db = openDb(":memory:");
    expect(() =>
      transaction(db, () => {
        db.exec("INSERT INTO instructions (text, created_at) VALUES ('x', 'now')");
        throw new Error("stop");
      }),
    ).toThrow("stop");
    expect(db.prepare("SELECT count(*) AS n FROM instructions").get()).toEqual({ n: 0 });
  });
});

describe("projectFor", () => {
  it("maps subdirectories and worktrees to the main checkout", () => {
    const root = join(tempDir(), "app");
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
        stdio: "ignore",
      });
    git("init", root);
    git("-C", root, "commit", "--allow-empty", "-m", "first");
    const worktree = join(tempDir(), "wt");
    git("-C", root, "worktree", "add", worktree);
    expect(projectFor(root)).toBe(root);
    expect(projectFor(worktree)).toBe(root);
  });

  it("uses the directory itself outside git, even when it is gone", () => {
    expect(projectFor("/no/such/place")).toBe("/no/such/place");
  });
});

describe("redact", () => {
  it.each([
    ["key sk-ant-api03-abcdefghijklmnopqrstuvwxyz", "key [redacted api key]"],
    [`ghp_${"a".repeat(36)}`, "[redacted github token]"],
    ["AKIAABCDEFGHIJKLMNOP", "[redacted aws key]"],
    ["postgres://app:hunter2@db/x", "postgres://app:[redacted]@db/x"],
    ["Authorization: Bearer abcdefghijklmnop1234", "Authorization: Bearer [redacted]"],
    ['DB_PASSWORD="correct-horse"', 'DB_PASSWORD="[redacted]"'],
    ['{"apiKey": "abcdefgh1234"}', '{"apiKey": "[redacted]"}'],
    ["-----BEGIN RSA PRIVATE KEY-----\nabc\n", "[redacted private key]"],
  ])("hides %s", (input, expected) => {
    expect(redact(input)).toBe(expected);
  });

  it("leaves ordinary text alone", () => {
    const text = "Rename the token parser, then run the password tests at https://example.com/a:b";
    expect(redact(text)).toBe(text);
  });
});

describe("main", () => {
  it("prints help and the version without opening a database", async () => {
    const context = testContext({
      db: () => {
        throw new Error("opened");
      },
    });
    expect(await main([], context)).toBe(0);
    expect(await main(["--version"], context)).toBe(0);
  });

  it("rejects an unknown command", async () => {
    const context = testContext();
    expect(await main(["toString"], context)).toBe(2);
    expect(context.errors[0]).toContain("Unknown command");
  });
});
