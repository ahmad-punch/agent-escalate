import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

const cache = new Map<string, string>();

/**
 * The directory that identifies a project: the main checkout for a git repository, so
 * every worktree shares one memory, or the directory itself outside git.
 */
export function projectFor(cwd: string): string {
  const key = resolve(cwd);
  const known = cache.get(key);
  if (known) return known;
  const project = gitRoot(key) ?? realpathOr(key);
  cache.set(key, project);
  return project;
}

/** The top of the checkout holding `cwd`, which for a worktree is the worktree itself. */
export function checkoutFor(cwd: string): string {
  try {
    return execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return cwd;
  }
}

function gitRoot(cwd: string): string | null {
  try {
    const common = execFileSync(
      "git",
      ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    return basename(common) === ".git" ? realpathOr(dirname(common)) : realpathOr(common);
  } catch {
    return null;
  }
}

/** Old transcripts name directories that may no longer exist. */
function realpathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}
