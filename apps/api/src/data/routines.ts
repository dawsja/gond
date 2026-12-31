import { nextRun, plainMarkdown, type Routine, type RoutineHistory, type RoutineInput, type RoutineRun, type RoutineTrigger } from "@gond/shared";
import type { Database } from "bun:sqlite";
import { Cron } from "croner";
import { ensureDatabase, transaction } from "../db/init.ts";
import { settingsChanged, threadChanged } from "../events.ts";
import { newId, now } from "../ids.ts";
import { botOwner } from "./bots.ts";
import { cardWork, listApprovals, pausedApprovals } from "./approvals.ts";
import { insertMessage } from "./threads.ts";
import { localMidnight } from "./usage.ts";
import { completeRun, interruptClosedRuns, keepOutcome } from "./run-results.ts";
export { nextRun } from "@gond/shared";

type Row = {
  id: string;
  bot_id: string;
  name: string;
  cron: string;
  timezone: string;
  prompt: string;
  enabled: number;
  watch: number;
  once: number;
  skill_id: string | null;
  event: string | null;
  event_id: string | null;
  last_run_at: string | null;
  next_run_at: string | null;
  failures: number;
  retry_at: string | null;
  created_at: string;
  updated_at: string;
};

function eventOf(raw: string | null): RoutineTrigger | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as RoutineTrigger;
  } catch {
    return null;
  }
}

function toRoutine(row: Row): Routine {
  return {
    id: row.id,
    botId: row.bot_id,
    name: row.name,
    cron: row.cron,
    timezone: row.timezone,
    prompt: row.prompt,
    enabled: row.enabled === 1,
    watch: row.watch === 1,
    once: row.once === 1,
    trigger: eventOf(row.event),
    skillId: row.skill_id,
    lastRunAt: row.last_run_at,
    nextRunAt: row.next_run_at,
    failures: row.failures,
    retryAt: row.retry_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function previewRuns(cron: string, timezone: string, count = 3): string[] {
  const job = new Cron(cron, { timezone, paused: true });
  const runs = job.nextRuns(count).map((d) => d.toISOString());
  job.stop();
  return runs;
}

export function listRoutines(botId?: string): Routine[] {
  const rows = ensureDatabase()
    .query(`SELECT * FROM gond_routines ${botId ? "WHERE bot_id = ?" : ""} ORDER BY created_at ASC`)
    .all(...(botId ? [botId] : [])) as Row[];
  return rows.map(toRoutine);
}

export function profileRoutines(userId: string): Routine[] {
  const rows = ensureDatabase().query(`SELECT r.* FROM gond_routines r JOIN gond_bots b ON b.id = r.bot_id
    WHERE b.user_id = ? ORDER BY r.created_at ASC`).all(userId) as Row[];
  return rows.map(toRoutine);
}

export function getRoutine(id: string): Routine | null {
  const row = ensureDatabase().query("SELECT * FROM gond_routines WHERE id = ?").get(id) as Row | null;
  return row ? toRoutine(row) : null;
}

function nextRunAt(routine: { enabled: boolean; cron: string; timezone: string; trigger?: RoutineTrigger | null }): string | null {
  return routine.enabled && !routine.trigger ? (nextRun(routine.cron, routine.timezone)?.toISOString() ?? null) : null;
}

export function createRoutine(botId: string, input: Omit<RoutineInput, "skillId" | "watch"> & { skillId?: string | null; watch?: boolean; once?: boolean; trigger?: RoutineTrigger | null }): Routine {
  const id = newId("r");
  const at = now();
  const trigger = input.trigger ?? null;
  const cron = trigger ? "" : input.cron;
  ensureDatabase()
    .query("INSERT INTO gond_routines (id, bot_id, name, cron, timezone, prompt, enabled, watch, once, skill_id, event, next_run_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(id, botId, input.name, cron, input.timezone, input.prompt, input.enabled ? 1 : 0, input.watch ? 1 : 0, input.once && !trigger ? 1 : 0, input.skillId ?? null, trigger ? JSON.stringify(trigger) : null, nextRunAt({ ...input, cron, trigger }), at, at);
  settingsChanged(botOwner(botId));
  return getRoutine(id)!;
}

export function updateRoutine(id: string, patch: Partial<RoutineInput>): Routine | null {
  const current = getRoutine(id);
  if (!current) return null;
  const next = { ...current, ...patch };
  ensureDatabase()
    .query("UPDATE gond_routines SET name = ?, cron = ?, timezone = ?, prompt = ?, enabled = ?, watch = ?, skill_id = ?, next_run_at = ?, updated_at = ?, failures = 0, retry_at = NULL, watch_snapshot = NULL WHERE id = ?")
    .run(next.name, next.cron, next.timezone, next.prompt, next.enabled ? 1 : 0, next.watch ? 1 : 0, next.skillId ?? null, nextRunAt(next), now(), id);
  settingsChanged(routineOwner(id));
  return getRoutine(id);
}

export function deleteRoutine(id: string): boolean {
  const owner = routineOwner(id);
  const { changed, queued } = transaction((db) => {
    const queued = db.query(`DELETE FROM gond_messages WHERE author = 'routine' AND answered_at IS NULL AND claimed_by IS NULL
      AND id IN (SELECT message_id FROM gond_routine_runs WHERE routine_id = ? AND status = 'started')
      RETURNING thread_id`).all(id) as { thread_id: string }[];
    const changed = db.query("DELETE FROM gond_routines WHERE id = ?").run(id).changes;
    return { changed, queued };
  });
  if (queued.length) threadChanged(queued[0]!.thread_id, true);
  if (changed) settingsChanged(owner);
  return changed > 0;
}

/** The trigger Composio keeps for a routine while it is on, or null once it is given up. */
export function setRoutineEventId(id: string, eventId: string | null): boolean {
  return ensureDatabase().query("UPDATE gond_routines SET event_id = ? WHERE id = ?").run(eventId, id).changes > 0;
}

export function routineEventId(id: string): string | null {
  return (ensureDatabase().query("SELECT event_id FROM gond_routines WHERE id = ?").get(id) as { event_id: string | null } | null)?.event_id ?? null;
}

export function routineForEvent(eventId: string): { routine: Routine; userId: string } | null {
  const row = ensureDatabase().query("SELECT r.*, b.user_id AS owner FROM gond_routines r JOIN gond_bots b ON b.id = r.bot_id WHERE r.event_id = ?").get(eventId) as (Row & { owner: string | null }) | null;
  return row?.owner ? { routine: toRoutine(row), userId: row.owner } : null;
}

export function armedRoutines(): { routine: Routine; userId: string; eventId: string }[] {
  const rows = ensureDatabase().query("SELECT r.*, b.user_id AS owner FROM gond_routines r JOIN gond_bots b ON b.id = r.bot_id WHERE r.event_id IS NOT NULL").all() as (Row & { owner: string | null })[];
  return rows.flatMap((row) => (row.owner && row.event_id ? [{ routine: toRoutine(row), userId: row.owner, eventId: row.event_id }] : []));
}

export function eventRoutinesOf(userId: string): Routine[] {
  const rows = ensureDatabase().query("SELECT r.* FROM gond_routines r JOIN gond_bots b ON b.id = r.bot_id WHERE b.user_id = ? AND r.event IS NOT NULL").all(userId) as Row[];
  return rows.map(toRoutine);
}

export function waitingRun(routineId: string): { messageId: string; body: string } | null {
  return ensureDatabase()
    .query(`SELECT m.id AS messageId, m.body FROM gond_routine_runs r INDEXED BY gond_routine_runs_started
      JOIN gond_messages m ON m.id = r.message_id WHERE r.routine_id = ? AND r.status = 'started' AND r.manual = 0
      AND m.answered_at IS NULL AND m.claimed_by IS NULL ORDER BY r.started_at DESC LIMIT 1`)
    .get(routineId) as { messageId: string; body: string } | null;
}

export function joinWaitingRun(messageId: string, body: string): boolean {
  return ensureDatabase().query("UPDATE gond_messages SET body = ? WHERE id = ? AND answered_at IS NULL AND claimed_by IS NULL").run(body, messageId).changes > 0;
}

export function runsSince(routineId: string, since: string): number {
  return (ensureDatabase().query("SELECT COUNT(*) AS n FROM gond_routine_runs WHERE routine_id = ? AND manual = 0 AND started_at >= ?").get(routineId, since) as { n: number }).n;
}

const deliveryCutoff = (at: Date) => new Date(at.getTime() - 7 * 86_400_000).toISOString();

export function receivedDelivery(routineId: string, deliveryId: string, at: Date): boolean {
  return Boolean(ensureDatabase().query("SELECT 1 FROM gond_event_receipts WHERE routine_id = ? AND delivery_id = ? AND received_at >= ?")
    .get(routineId, deliveryId, deliveryCutoff(at)));
}

export function acceptDelivery(routineId: string, deliveryId: string, at: Date): boolean {
  const db = ensureDatabase();
  db.query("DELETE FROM gond_event_receipts WHERE received_at < ?").run(deliveryCutoff(at));
  return db.query("INSERT INTO gond_event_receipts (routine_id, delivery_id, received_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING")
    .run(routineId, deliveryId, at.toISOString()).changes > 0;
}

function waitingCards(routineId: string, threadId: string, includePending = false) {
  const db = ensureDatabase();
  const cards = pausedApprovals(threadId);
  if (includePending) cards.push(...listApprovals({ threadId, status: "pending" }));
  const waiting = new Map<string, RoutineRun>();
  for (const card of cards) {
    const work = cardWork(card.id);
    if (!work) continue;
    const row = db.query(`SELECT x.started_at AS at, m.id AS messageId FROM gond_routine_runs x
      LEFT JOIN gond_messages m ON m.thread_id = ? AND m.kind = 'approval' AND m.approval_id = ?
      WHERE x.routine_id = ? AND x.message_id = ?`).get(threadId, card.id, routineId, work.answering) as { at: string; messageId: string | null } | null;
    if (row) waiting.set(work.answering, { ...row, outcome: "waiting", preview: null });
  }
  return waiting;
}

const HISTORY_PAGE = 12;

export function routineHistory(routine: Routine, threadId: string, options: { before?: string; day?: string; failed?: boolean } = {}): RoutineHistory {
  const db = ensureDatabase();
  const active = waitingCards(routine.id, threadId, true);
  const started = db.query(`SELECT x.started_at AS at, m.id AS messageId, m.claimed_by AS claimed
    FROM gond_routine_runs x INDEXED BY gond_routine_runs_started JOIN gond_messages m ON m.id = x.message_id
    WHERE x.routine_id = ? AND x.status = 'started' AND m.thread_id = ? AND m.answered_at IS NULL
    ORDER BY x.started_at DESC`).all(routine.id, threadId) as { at: string; messageId: string; claimed: string | null }[];
  for (const { at, messageId, claimed } of started) {
    if (!active.has(messageId)) active.set(messageId, { at, messageId, outcome: claimed ? "running" : "queued", preview: null });
  }

  const conditions = ["x.routine_id = ?", "x.finished_at IS NOT NULL"];
  const args = [routine.id];
  if (options.failed) conditions.push("x.status = 'failed'");
  if (options.before) {
    conditions.push("(x.finished_at, x.rowid) < (SELECT finished_at, rowid FROM gond_routine_runs WHERE id = ? AND routine_id = ?)");
    args.push(options.before, routine.id);
  }
  if (options.day) {
    const wall = Date.parse(options.day);
    conditions.push("x.finished_at >= ? AND x.finished_at < ?");
    args.push(localMidnight(wall, routine.timezone).toISOString(), localMidnight(wall + 86_400_000, routine.timezone).toISOString());
  }
  if (active.size) {
    conditions.push("(x.message_id IS NULL OR x.message_id NOT IN (SELECT value FROM json_each(?)))");
    args.push(JSON.stringify([...active.keys()]));
  }
  const history = db.query(`SELECT x.id, x.finished_at AS at, COALESCE(x.outcome, x.status) AS outcome,
    COALESCE(a.id, e.id, m.id) AS messageId, substr(COALESCE(a.body, e.body), 1, 500) AS preview
    FROM gond_routine_runs x LEFT JOIN gond_messages m ON m.id = x.message_id AND m.thread_id = ? AND m.author = 'routine'
    LEFT JOIN gond_messages a ON a.id = (SELECT id FROM gond_messages INDEXED BY gond_message_answers WHERE answering = m.id AND thread_id = m.thread_id
      AND author = ? AND kind = 'message' ORDER BY rowid DESC LIMIT 1)
    LEFT JOIN gond_messages e ON e.id = x.failure_id AND e.thread_id = m.thread_id AND e.author = 'system' AND e.kind = 'event'
    WHERE ${conditions.join(" AND ")}
    ORDER BY x.finished_at DESC, x.rowid DESC LIMIT ?`).all(threadId, routine.botId, ...args, HISTORY_PAGE + 1) as (RoutineRun & { id: string })[];
  const before = history.length > HISTORY_PAGE ? history[HISTORY_PAGE - 1]!.id : null;
  const runs = history.slice(0, HISTORY_PAGE).map(({ at, outcome, messageId, preview }) => ({
    at, outcome, messageId, preview: preview ? plainMarkdown(preview).slice(0, 180) : null,
  }));
  return { active: [...active.values()], runs, before };
}

function running(routineId: string, threadId: string | null): boolean {
  const db = ensureDatabase();
  if (threadId && waitingCards(routineId, threadId).size) return true;
  interruptClosedRuns(db, now(), routineId);
  return Boolean(db.query("SELECT 1 FROM gond_routine_runs WHERE routine_id = ? AND status = 'started' LIMIT 1").get(routineId));
}

export function claimDueRoutines(at = new Date(), skipped?: Set<string>): Routine[] {
  const db = ensureDatabase();
  const rows = db.query(`SELECT r.*, b.thread_id FROM gond_routines r LEFT JOIN gond_bots b ON b.id = r.bot_id
                         WHERE r.enabled = 1 AND r.next_run_at <= ? AND COALESCE(b.hidden, 0) = 0`).all(at.toISOString()) as (Row & { thread_id: string | null })[];
  const due: Routine[] = [];
  for (const row of rows) {
    let next: string | null = null;
    try {
      next = row.once ? null : (nextRun(row.cron, row.timezone, at)?.toISOString() ?? null);
    } catch {
      next = null;
    }
    if (running(row.id, row.thread_id)) {
      if (!row.once) {
        db.query("UPDATE gond_routines SET next_run_at = ?, overlap_skips = overlap_skips + 1 WHERE id = ?").run(next, row.id);
        db.query(`INSERT INTO gond_routine_runs (id, routine_id, status, started_at, finished_at, scheduled, outcome)
          VALUES (?, ?, 'skipped', ?, ?, 1, 'overlap')`).run(newId("rr"), row.id, at.toISOString(), at.toISOString());
        keepOutcome(db, row.bot_id, row.id, "overlap", at.toISOString());
        skipped?.add(row.bot_id);
      }
      continue;
    }
    const enabled = row.once ? 0 : row.enabled;
    db.query("UPDATE gond_routines SET last_run_at = ?, next_run_at = ?, enabled = ? WHERE id = ?").run(at.toISOString(), next, enabled, row.id);
    due.push(toRoutine({ ...row, enabled, last_run_at: at.toISOString(), next_run_at: next }));
  }
  return due;
}

type RunSource = "manual" | "schedule" | "event";

export function insertRoutineRun(db: Database, routine: Routine, threadId: string, source: RunSource, body = routinePrompt(routine)) {
  const messageId = insertMessage(db, { threadId, author: "routine", body });
  recordRoutineRun(routine.id, messageId, source);
}

export function runRoutineNow(routine: Routine, threadId: string): boolean {
  const queued = transaction((db) => {
    if (running(routine.id, threadId)) return false;
    const body = routine.trigger ? `${routinePrompt(routine)}\n\nThis is a manual run without an app event. If you need event data, ask for it. Do not replay a previous event.` : routinePrompt(routine);
    insertRoutineRun(db, routine, threadId, "manual", body);
    return true;
  });
  if (queued) threadChanged(threadId);
  return queued;
}

export function recordRoutineRun(routineId: string, messageId: string | null, source: RunSource = "schedule") {
  ensureDatabase().query("INSERT INTO gond_routine_runs (id, routine_id, message_id, status, started_at, scheduled, manual) VALUES (?, ?, ?, 'started', ?, ?, ?)").run(newId("rr"), routineId, messageId, now(), Number(source === "schedule"), Number(source === "manual"));
}

export function finishRoutineRun(messageId: string, result: boolean | "account" | "quiet" | "unchanged" | "interrupted", at = new Date(), snapshot?: string, failureId?: string) {
  const outcome = result === true ? "done" : result === false ? "failed" : result;
  const quiet = outcome === "quiet" || outcome === "unchanged";
  const { bot, thread } = transaction((db) => {
    const bot = completeRun(db, messageId, outcome, at, snapshot, failureId);
    const thread = quiet ? db.query("DELETE FROM gond_messages WHERE id = ? AND author = 'routine' RETURNING thread_id").get(messageId) as { thread_id: string } | null : null;
    if (!quiet) db.query("UPDATE gond_messages SET answered_at = ?, claimed_by = NULL WHERE id = ? AND author = 'routine'").run(at.toISOString(), messageId);
    return { bot, thread };
  });
  if (thread) threadChanged(thread.thread_id, true);
  if (bot) settingsChanged(botOwner(bot));
}

function routineOwner(routineId: string): string | null {
  const row = ensureDatabase().query("SELECT b.user_id FROM gond_routines r JOIN gond_bots b ON b.id = r.bot_id WHERE r.id = ?").get(routineId) as { user_id: string | null } | null;
  return row?.user_id ?? null;
}

export function routinePrompt(routine: Routine): string {
  const skill = routine.skillId ? getSkillForRoutine(routine.skillId, routineOwner(routine.id)) : null;
  return `[${routine.watch ? "Watch" : "Routine"}: ${routine.name}]${skill ? ` Use /${skill.slug}.` : ""} ${routine.prompt}`;
}

function getSkillForRoutine(id: string, userId: string | null): { slug: string } | null {
  return ensureDatabase().query("SELECT slug FROM gond_skills WHERE id = ? AND user_id IS ?").get(id, userId) as { slug: string } | null;
}
