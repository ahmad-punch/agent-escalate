import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

export interface TranscriptFile {
  path: string;
  sessionId: string;
  /** Set for a subagent transcript: the session that spawned it. */
  parentId: string | null;
  size: number;
  mtimeMs: number;
}

export function transcriptsRoot(env: NodeJS.ProcessEnv): string {
  return join(env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude"), "projects");
}

/** Claude Code names a project's directory after its path, with every other character as "-". */
export function encodeProjectDir(path: string): string {
  return path.replace(/[^A-Za-z0-9]/g, "-");
}

/**
 * Every transcript under `root`, newest first. With `project` set, only the directories
 * named for that path or for something below it (such as a worktree inside it).
 */
export function findTranscripts(root: string, project?: string): TranscriptFile[] {
  const prefix = project === undefined ? undefined : encodeProjectDir(project);
  const files: TranscriptFile[] = [];
  for (const dir of listDirectories(root)) {
    if (prefix !== undefined && !dir.startsWith(prefix)) continue;
    files.push(...transcriptsInProjectDir(join(root, dir)));
  }
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** One session's transcript and the subagent transcripts stored beside it. */
export function transcriptWithSubagents(transcriptPath: string): TranscriptFile[] {
  const own = describe(transcriptPath);
  const sessionDir = transcriptPath.replace(/\.jsonl$/, "");
  return [...(own ? [own] : []), ...subagentTranscripts(sessionDir)];
}

function transcriptsInProjectDir(dir: string): TranscriptFile[] {
  const files: TranscriptFile[] = [];
  for (const entry of safeReaddir(dir)) {
    const path = join(dir, entry.name);
    if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      const file = describe(path);
      if (file) files.push(file);
    } else if (entry.isDirectory()) {
      files.push(...subagentTranscripts(path));
    }
  }
  return files;
}

function subagentTranscripts(sessionDir: string): TranscriptFile[] {
  const parentId = basename(sessionDir);
  const subagents = join(sessionDir, "subagents");
  let names: string[];
  try {
    names = readdirSync(subagents, { recursive: true, encoding: "utf8" });
  } catch {
    return [];
  }
  const files: TranscriptFile[] = [];
  for (const name of names.filter((n) => n.endsWith(".jsonl"))) {
    const file = describe(join(subagents, name), parentId);
    if (file) files.push(file);
  }
  return files;
}

function describe(path: string, parentId: string | null = null): TranscriptFile | null {
  try {
    const stats = statSync(path);
    if (!stats.isFile()) return null;
    const name = basename(path, ".jsonl");
    // Subagent records carry the parent's session id, so the file name is the only unique part.
    const sessionId = parentId === null ? name : `${parentId}:${name}`;
    return { path, sessionId, parentId, size: stats.size, mtimeMs: stats.mtimeMs };
  } catch {
    return null;
  }
}

function listDirectories(root: string): string[] {
  return safeReaddir(root)
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

function safeReaddir(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}
