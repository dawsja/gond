import type { Message } from "@gond/shared";
import { ensureDatabase } from "../db/init.ts";
import { now } from "../ids.ts";
import { getMessage } from "./threads.ts";

type ThreadSummary = { summary: string; through: string; throughId: string | null; updatedAt: string };

const TRANSCRIPT_KINDS = "kind IN ('message', 'approval', 'signin')";

export function getSummary(threadId: string): ThreadSummary | null {
  return ensureDatabase().query("SELECT summary, through, through_id AS throughId, updated_at AS updatedAt FROM gond_thread_summaries WHERE thread_id = ?").get(threadId) as ThreadSummary | null;
}

export function setSummary(threadId: string, summary: string, through: string, throughId: string) {
  ensureDatabase()
    .query(`INSERT INTO gond_thread_summaries (thread_id, summary, through, through_id, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (thread_id) DO UPDATE SET summary = excluded.summary, through = excluded.through, through_id = excluded.through_id, updated_at = excluded.updated_at`)
    .run(threadId, summary, through, throughId, now());
}

/**
 * The messages that have dropped out of the last `window` a prompt carries
 * and aren't in the summary yet, oldest first.
 */
export function unsummarized(threadId: string, window: number, through: string | null, throughId: string | null = null): Message[] {
  // By position, not by the window's first timestamp: messages can share a millisecond.
  const rows = ensureDatabase()
    .query(`SELECT id FROM gond_messages WHERE thread_id = ? AND ${TRANSCRIPT_KINDS}
      AND (created_at, rowid) > (?, COALESCE((SELECT rowid FROM gond_messages WHERE id = ?), 0))
      ORDER BY created_at ASC, rowid ASC`)
    .all(threadId, through ?? "", throughId) as { id: string }[];
  return rows
    .slice(0, Math.max(0, rows.length - window))
    .map((row) => getMessage(row.id))
    .filter((message): message is Message => message !== null);
}
