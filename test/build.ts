import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { join } from "node:path";

let built: string | undefined;

/** Builds the CLI once per test file into a temp directory and returns the path of cli.js. */
export function buildCli(): string {
  if (built) return built;
  // Inside the repository, so the bundle can resolve its dependencies from node_modules.
  const parent = join(process.cwd(), "node_modules", ".cache", "ae-test-builds");
  mkdirSync(parent, { recursive: true });
  const out = realpathSync(mkdtempSync(join(parent, "build-")));
  execFileSync(join(process.cwd(), "node_modules", ".bin", "tsup"), ["--out-dir", out], {
    stdio: "ignore",
  });
  built = join(out, "cli.js");
  return built;
}
