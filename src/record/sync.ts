import { createReadStream } from "node:fs";
import { type Db, transaction } from "../db.js";
import { projectFor } from "../project.js";
import { type ParsedRecord, parseRecord, type RecordedMessage } from "./parse.js";
import type { TranscriptFile } from "./transcripts.js";

export interface SyncOptions {
  now: Date;
  /** Epoch milliseconds after which no more is read. What was read by then is still saved. */
  deadline?: number;
}

export interface SyncReport {
  /** Sessions that gained messages. */
  sessions: number;
  messages: number;
  /** Lines that were not valid JSON or were too large to hold. */
  skippedLines: number;
  unreadable: string[];
  timedOut: boolean;
}

/** A single line this large is not a conversation turn; holding it would cost more than it is worth. */
const MAX_LINE_BYTES = 64 * 1024 * 1024;
const NEWLINE = 0x0a;
// A cheap test on the raw bytes, so lines of other kinds are never parsed.
const TURN_MARKERS = [Buffer.from('"type":"user"'), Buffer.from('"type":"assistant"')];

interface StoredSession {
  bytesRead: number;
}

interface FileScan {
  messages: RecordedMessage[];
  cwd: string | null;
  branch: string | null;
  firstAt: string | null;
  lastAt: string | null;
  sawTurn: boolean;
  skipped: number;
  /** Where the next read should start: just past the last complete line. */
  offset: number;
  timedOut: boolean;
}

export async function syncTranscripts(
  db: Db,
  files: readonly TranscriptFile[],
  options: SyncOptions,
): Promise<SyncReport> {
  const report: SyncReport = {
    sessions: 0,
    messages: 0,
    skippedLines: 0,
    unreadable: [],
    timedOut: false,
  };
  const known = storedSessions(db);
  for (const file of files) {
    if (options.deadline !== undefined && Date.now() >= options.deadline) {
      report.timedOut = true;
      break;
    }
    const stored = known.get(file.path);
    // A smaller file was rewritten, so start over; uids make the second read harmless.
    const from = stored && stored.bytesRead <= file.size ? stored.bytesRead : 0;
    if (stored && from === file.size) continue;
    try {
      const scan = await scanFile(file, from, options);
      const added = saveScan(db, file, scan, options.now);
      report.skippedLines += scan.skipped;
      report.timedOut ||= scan.timedOut;
      if (added > 0) report.sessions += 1;
      report.messages += added;
    } catch (error) {
      report.unreadable.push(`${file.path} (${error instanceof Error ? error.message : error})`);
    }
  }
  return report;
}

function storedSessions(db: Db): Map<string, StoredSession> {
  const rows = db.prepare("SELECT transcript_path, bytes_read FROM sessions").all() as Array<{
    transcript_path: string;
    bytes_read: number;
  }>;
  return new Map(rows.map((row) => [row.transcript_path, { bytesRead: row.bytes_read }]));
}

async function scanFile(
  file: TranscriptFile,
  from: number,
  options: SyncOptions,
): Promise<FileScan> {
  const scan: FileScan = {
    messages: [],
    cwd: null,
    branch: null,
    firstAt: null,
    lastAt: null,
    sawTurn: false,
    skipped: 0,
    offset: from,
    timedOut: false,
  };
  const subagent = file.parentId !== null;
  const fallbackAt = options.now.toISOString();
  const onLine = (line: Buffer, lineStart: number) => {
    if (!TURN_MARKERS.some((marker) => line.includes(marker))) return;
    try {
      const parsed = parseRecord(line.toString("utf8"), {
        subagent,
        fallbackId: `${file.sessionId}@${lineStart}`,
        fallbackAt,
      });
      if (parsed) absorb(scan, parsed);
    } catch {
      scan.skipped += 1;
    }
  };
  const result = await readCompleteLines(file.path, from, onLine, options.deadline, () => {
    scan.skipped += 1;
  });
  scan.offset = result.offset;
  scan.timedOut = result.timedOut;
  return scan;
}

function absorb(scan: FileScan, record: ParsedRecord): void {
  scan.sawTurn = true;
  scan.cwd ??= record.cwd;
  scan.branch = record.branch ?? scan.branch;
  if (record.at) {
    if (scan.firstAt === null || record.at < scan.firstAt) scan.firstAt = record.at;
    if (scan.lastAt === null || record.at > scan.lastAt) scan.lastAt = record.at;
  }
  scan.messages.push(...record.messages);
}

/**
 * Streams the file from `from`, calling `onLine` for each newline-terminated line. A final
 * line without its newline is left alone: the writer may still be in the middle of it.
 */
async function readCompleteLines(
  path: string,
  from: number,
  onLine: (line: Buffer, start: number) => void,
  deadline: number | undefined,
  onOversize: () => void,
): Promise<{ offset: number; timedOut: boolean }> {
  let offset = from;
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  let lineBytes = 0;
  let discarding = false;
  const stream = createReadStream(path, { start: from, highWaterMark: 1024 * 1024 });
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(NEWLINE, start);
      if (end === -1) {
        const rest = chunk.subarray(start);
        lineBytes += rest.length;
        if (!discarding) {
          pending.push(rest);
          pendingBytes += rest.length;
          if (pendingBytes > MAX_LINE_BYTES) {
            onOversize();
            pending = [];
            discarding = true;
          }
        }
        break;
      }
      const lineLength = lineBytes + (end - start);
      if (discarding) {
        discarding = false;
      } else {
        const line =
          pending.length === 0
            ? chunk.subarray(start, end)
            : Buffer.concat([...pending, chunk.subarray(start, end)]);
        onLine(line, offset);
      }
      pending = [];
      pendingBytes = 0;
      lineBytes = 0;
      offset += lineLength + 1;
      start = end + 1;
    }
    if (deadline !== undefined && Date.now() >= deadline) {
      stream.destroy();
      return { offset, timedOut: true };
    }
  }
  return { offset, timedOut: false };
}

function saveScan(db: Db, file: TranscriptFile, scan: FileScan, now: Date): number {
  if (!scan.sawTurn) return 0;
  const nowIso = now.toISOString();
  const project = scan.cwd ? projectFor(scan.cwd) : "(unknown)";
  return transaction(db, () => {
    db.prepare(
      `INSERT INTO sessions
         (id, source, project, parent_id, branch, transcript_path, bytes_read, started_at, last_at)
       VALUES (?, 'claude-code', ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (transcript_path) DO UPDATE SET
         bytes_read = excluded.bytes_read,
         branch = coalesce(excluded.branch, branch),
         started_at = min(started_at, excluded.started_at),
         last_at = max(last_at, excluded.last_at)`,
    ).run(
      file.sessionId,
      project,
      file.parentId,
      scan.branch,
      file.path,
      scan.offset,
      scan.firstAt ?? nowIso,
      scan.lastAt ?? nowIso,
    );
    const insert = db.prepare(
      "INSERT OR IGNORE INTO messages (uid, session_id, role, kind, text, at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    let added = 0;
    for (const message of scan.messages) {
      const { changes } = insert.run(
        message.uid,
        file.sessionId,
        message.role,
        message.kind,
        message.text,
        message.at,
      );
      added += Number(changes);
    }
    return added;
  });
}
