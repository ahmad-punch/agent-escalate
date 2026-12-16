import type { Db } from "../db.js";

export interface SearchHit {
  at: string;
  sessionId: string;
  role: string;
  kind: string;
  snippet: string;
}

export interface SearchOptions {
  /** Limits the search to one project; null searches every project. */
  project: string | null;
  limit: number;
}

/** Plain words only: each becomes a quoted FTS term, so no input can be read as FTS syntax. */
export function toFtsQuery(input: string): string | null {
  const words = input.match(/[\p{L}\p{N}_]+/gu);
  return words ? words.map((word) => `"${word}"`).join(" ") : null;
}

export function searchMessages(db: Db, input: string, options: SearchOptions): SearchHit[] {
  const query = toFtsQuery(input);
  if (query === null) return [];
  const rows = db
    .prepare(
      `SELECT m.at, m.session_id, m.role, m.kind,
              snippet(messages_fts, 0, '[', ']', '...', 14) AS snippet
       FROM messages_fts
       JOIN messages m ON m.id = messages_fts.rowid
       JOIN sessions s ON s.id = m.session_id
       WHERE messages_fts MATCH :query AND (:project IS NULL OR s.project = :project)
       ORDER BY messages_fts.rank
       LIMIT :limit`,
    )
    .all({ query, project: options.project, limit: options.limit }) as Array<{
    at: string;
    session_id: string;
    role: string;
    kind: string;
    snippet: string;
  }>;
  return rows.map((row) => ({
    at: row.at,
    sessionId: row.session_id,
    role: row.role,
    kind: row.kind,
    snippet: row.snippet.replace(/\s+/g, " ").trim(),
  }));
}
