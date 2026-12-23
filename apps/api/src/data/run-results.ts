import type { Database } from "bun:sqlite";
import { Cron } from "croner";

export function nextRun(cron: string, timezone: string, from = new Date()): Date | null {
  const job = new Cron(cron, { timezone, paused: true });
  const next = job.nextRun(from);
  job.stop();
  return next;
}

type Outcome = "done" | "quiet" | "failed" | "account" | "unchanged" | "interrupted";

export function keepOutcome(db: Database, bot: string, routine: string, outcome: Outcome | "overlap" | "backoff", at: string) {
  db.query("INSERT INTO gond_routine_history (bot_id, routine_id, outcome, occurred_at) VALUES (?, ?, ?, ?)").run(bot, routine, outcome, at);
  db.query(`DELETE FROM gond_routine_history WHERE rowid IN (
    SELECT rowid FROM gond_routine_history WHERE bot_id = ? ORDER BY occurred_at DESC, rowid DESC LIMIT -1 OFFSET 100
  )`).run(bot);
}

export function completeRun(db: Database, messageId: string, outcome: Outcome, at: Date, snapshot?: string): string | null {
  const stamp = at.toISOString();
  const failed = outcome === "failed" || outcome === "account";
  const status = failed ? "failed" : outcome === "interrupted" ? "interrupted" : "done";
  const run = db.query("UPDATE gond_routine_runs SET status = ?, finished_at = ? WHERE message_id = ? AND status = 'started' RETURNING routine_id")
    .get(status, stamp, messageId) as { routine_id: string } | null;
  if (!run) return null;
  const id = run.routine_id;
  const row = db.query("SELECT bot_id, once, enabled, failures, retry_at, cron, timezone, next_run_at FROM gond_routines WHERE id = ?").get(id) as {
    bot_id: string; once: number; enabled: number; failures: number; retry_at: string | null; cron: string; timezone: string; next_run_at: string | null;
  };
  keepOutcome(db, row.bot_id, id, outcome, stamp);
  if (row.once) {
    if (status === "done" && !row.enabled) db.query("DELETE FROM gond_routines WHERE id = ?").run(id);
    return row.bot_id;
  }
  if (outcome === "interrupted") return null;
  const failures = failed ? row.failures + 1 : 0;
  const hours = outcome === "account" || failures >= 4 ? 4 : failures === 3 ? 1 : 0;
  const retryAt = hours ? new Date(at.getTime() + hours * 3_600_000) : null;
  let next = row.next_run_at;
  if (next && retryAt && next < retryAt.toISOString()) {
    keepOutcome(db, row.bot_id, id, "backoff", stamp);
    next = nextRun(row.cron, row.timezone, new Date(retryAt.getTime() - 1))?.toISOString() ?? null;
  } else if (next && row.retry_at && !failed) {
    next = nextRun(row.cron, row.timezone, at)?.toISOString() ?? null;
  }
  db.query(`UPDATE gond_routines SET failures = ?, retry_at = ?, next_run_at = ?,
            watch_snapshot = COALESCE(?, watch_snapshot) WHERE id = ?`)
    .run(failures, retryAt?.toISOString() ?? null, next, !failed && snapshot ? snapshot : null, id);
  return row.bot_id;
}

export function interruptClosedRuns(db: Database, stamp: string, routineId?: string) {
  const closed = db.query(`UPDATE gond_routine_runs SET status = 'interrupted', finished_at = ?
    WHERE status = 'started' AND (? IS NULL OR routine_id = ?) AND NOT EXISTS (
      SELECT 1 FROM gond_messages m WHERE m.id = gond_routine_runs.message_id AND m.answered_at IS NULL
    ) RETURNING routine_id`).all(stamp, routineId ?? null, routineId ?? null) as { routine_id: string }[];
  for (const { routine_id } of closed) {
    const routine = db.query("SELECT bot_id FROM gond_routines WHERE id = ?").get(routine_id) as { bot_id: string };
    keepOutcome(db, routine.bot_id, routine_id, "interrupted", stamp);
  }
}

export function reconcileAnswers(db: Database, at: Date) {
  const answered = db.query(`SELECT DISTINCT m.id FROM gond_messages m JOIN gond_threads t ON t.id = m.thread_id
    JOIN gond_messages a ON a.answering = m.id AND a.author = t.bot_id AND a.thread_id = m.thread_id AND a.kind = 'message'
    WHERE t.kind = 'bot' AND (m.answered_at IS NULL OR EXISTS (
      SELECT 1 FROM gond_routine_runs r WHERE r.message_id = m.id AND r.status = 'started'
    ))`).all() as { id: string }[];
  for (const { id } of answered) {
    db.query("UPDATE gond_messages SET claimed_by = NULL, answered_at = COALESCE(answered_at, ?) WHERE id = ?").run(at.toISOString(), id);
    completeRun(db, id, "done", at);
  }
  interruptClosedRuns(db, at.toISOString());
  db.query(`DELETE FROM gond_interrupted_steps WHERE pending = 0 AND EXISTS (
    SELECT 1 FROM gond_messages m WHERE m.id = gond_interrupted_steps.message_id AND m.answered_at IS NOT NULL
  )`).run();
}
