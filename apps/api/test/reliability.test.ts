import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { botInputSchema, type Bot, type Message } from "@gond/shared";
import { Hono } from "hono";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBot, updateBot } from "../src/data/bots.ts";
import { createApproval, getApproval, pauseApproval, unpauseApprovals } from "../src/data/approvals.ts";
import { createDelegation, getDelegation } from "../src/data/delegations.ts";
import { createFollowUp, listFollowUps } from "../src/data/follow-ups.ts";
import { createRoutine, finishRoutineRun, getRoutine, routineHistory, runRoutineNow, updateRoutine } from "../src/data/routines.ts";
import { claimPendingMessages, getMessage, getThread, listMessages, markAnswered, postMessage } from "../src/data/threads.ts";
import { previousWrite, sendOnce } from "../src/data/action-receipts.ts";
import { saveConnection } from "../src/data/settings.ts";
import { setSecret } from "../src/data/secrets.ts";
import { backupFile, createBackup } from "../src/backup.ts";
import { rememberStep, takeInterrupted } from "../src/resume.ts";
import { checkWatch } from "../src/watch-check.ts";
import * as composio from "../src/composio.ts";
import { ensureDatabase, resetDbReady } from "../src/db/init.ts";
import { ROUTINE_HISTORY_VERSION, runMigrations } from "../src/db/migrations.ts";
import { closeDb } from "../src/db/sqlite.ts";
import { runDueFollowUps, runDueRoutines } from "../src/dispatcher.ts";
import { activeTurns, botTurn, deliverReply, reportBack, stopThread } from "../src/responder.ts";
import { threadsRoutes } from "../src/routes/threads.ts";

const owner = "reliability";
const bot = (name: string) => createBot(botInputSchema.parse({ name }), owner);
const schedule = { name: "Check", prompt: "Check the report", cron: "* * * * *", timezone: "UTC", enabled: true };
const later = (minutes: number) => new Date(Date.now() + minutes * 60_000);
let previous: string | undefined, dir: string;

function reopen() {
  closeDb();
  resetDbReady();
  return ensureDatabase();
}

beforeEach(() => {
  previous = process.env.GOND_DATA_DIR;
  dir = mkdtempSync(join(tmpdir(), "gond-reliability-"));
  process.env.GOND_DATA_DIR = dir;
  reopen();
});

afterEach(() => {
  closeDb();
  resetDbReady();
  if (previous === undefined) delete process.env.GOND_DATA_DIR;
  else process.env.GOND_DATA_DIR = previous;
  rmSync(dir, { recursive: true, force: true });
});

test("a failed run insert rolls back the reminder and its message, then a restart queues it just once", () => {
  const b = bot("Reminders");
  const once = createRoutine(b.id, { ...schedule, once: true });
  ensureDatabase().exec("CREATE TEMP TRIGGER fail_run BEFORE INSERT ON gond_routine_runs BEGIN SELECT RAISE(ABORT, 'test interruption'); END");
  expect(() => runDueRoutines(later(2))).toThrow("test interruption");
  const db = reopen();
  expect(getRoutine(once.id)).toEqual(once);
  expect(listMessages(b.threadId)).toHaveLength(0);
  runDueRoutines(later(3));
  runDueRoutines(later(4));
  const messages = listMessages(b.threadId);
  expect(messages).toHaveLength(1);
  expect(db.query("SELECT message_id FROM gond_routine_runs").all()).toEqual([{ message_id: messages[0]!.id }]);
  expect(getRoutine(once.id)?.enabled).toBe(false);
});

test("a hidden bot keeps its reminder and a failed follow-up post stays due", () => {
  const b = bot("Hidden");
  const reminder = createRoutine(b.id, { ...schedule, once: true });
  createFollowUp({ botId: b.id, threadId: b.threadId, note: "Check", dueAt: later(1) });
  updateBot(b.id, { hidden: true });
  runDueRoutines(later(2));
  runDueFollowUps(later(2));
  expect(getRoutine(reminder.id)?.enabled).toBe(true);
  expect(listFollowUps(b.id)).toHaveLength(1);
  updateBot(b.id, { hidden: false });
  ensureDatabase().exec("CREATE TEMP TRIGGER fail_prompt BEFORE INSERT ON gond_messages BEGIN SELECT RAISE(ABORT, 'test interruption'); END");
  expect(() => runDueFollowUps(later(3))).toThrow("test interruption");
  reopen();
  runDueFollowUps(later(4));
  expect(listFollowUps(b.id)).toHaveLength(0);
  expect(listMessages(b.threadId).map((m) => m.kind)).toEqual(["prompt"]);
});

test("overlapping ticks skip queued and claimed runs without blocking the next occurrence after stop", () => {
  const b = bot("Slow");
  const r = createRoutine(b.id, schedule);
  runDueRoutines(later(2));
  const first = listMessages(b.threadId)[0]!;
  runDueRoutines(later(4));
  ensureDatabase().query("UPDATE gond_messages SET claimed_by = 'worker' WHERE id = ?").run(first.id);
  runDueRoutines(later(6));
  expect(listMessages(b.threadId)).toHaveLength(1);
  expect(Date.parse(getRoutine(r.id)!.nextRunAt!)).toBeGreaterThan(later(6).getTime());
  expect(ensureDatabase().query("SELECT overlap_skips FROM gond_routines WHERE id = ?").get(r.id)).toEqual({ overlap_skips: 2 });
  markAnswered(first.id);
  reopen();
  expect(history(r.id)).toEqual(["overlap", "overlap", "interrupted"]);
  runDueRoutines(later(6));
  expect(listMessages(b.threadId)).toHaveLength(1);
  runDueRoutines(later(8));
  expect(listMessages(b.threadId)).toHaveLength(2);
  expect(ensureDatabase().query("SELECT status FROM gond_routine_runs WHERE message_id = ?").get(first.id)).toEqual({ status: "interrupted" });
});

function pause(b: Bot, messageId: string) {
  const card = createApproval({ botId: b.id, threadId: b.threadId, tool: "Bash", summary: "Check", input: {}, work: { answering: messageId, done: [] } });
  pauseApproval(card.id);
  return card.id;
}

test("a paused check blocks only its own routine until the card closes", () => {
  const b = bot("Approvals");
  const r = createRoutine(b.id, { ...schedule, watch: true });
  runDueRoutines(later(2));
  const first = listMessages(b.threadId)[0]!;
  const card = pause(b, first.id);
  markAnswered(first.id);
  finishRoutineRun(first.id, false);
  reopen();
  runDueRoutines(later(4));
  expect(runRoutineNow(r, b.threadId)).toBe(false);
  const pending = routineHistory(r, b.threadId);
  expect(pending.active.map((run) => run.outcome)).toEqual(["waiting"]);
  expect(pending.runs.map((run) => run.outcome)).toEqual(["overlap"]);
  expect(listMessages(b.threadId)).toHaveLength(1);
  const other = createRoutine(b.id, { ...schedule, name: "Other" });
  expect(runRoutineNow(other, b.threadId)).toBe(true);
  unpauseApprovals({ id: card });
  expect(routineHistory(r, b.threadId).active).toEqual([]);
  runDueRoutines(later(6));
  expect(listMessages(b.threadId)).toHaveLength(3);
});

test("manual runs keep a paused reminder and link the right result, even across restarts", async () => {
  const b = bot("Digest");
  const r = createRoutine(b.id, { ...schedule, prompt: "Private instructions", enabled: false, once: true });
  const queued = () => {
    expect(runRoutineNow(r, b.threadId)).toBe(true);
    return listMessages(b.threadId).at(-1)!;
  };
  const first = queued();
  claimPendingMessages("worker", () => 1);
  expect(routineHistory(r, b.threadId).active[0]?.outcome).toBe("running");
  const answer = postMessage({ threadId: b.threadId, author: b.id, answering: first.id, body: "**Three** new messages", answered: true });
  finishRoutineRun(first.id, true);
  expect(getRoutine(r.id)).toMatchObject({ enabled: false, nextRunAt: null });
  const second = queued();
  const failure = postMessage({ threadId: b.threadId, author: "system", kind: "event", body: "Mail is unavailable", answered: true });
  finishRoutineRun(second.id, false, new Date(), undefined, failure.id);
  const third = queued();
  await stopThread(b.threadId);
  expect(routineHistory(r, b.threadId).active).toEqual([]);
  reopen();
  const { runs } = routineHistory(r, b.threadId);
  expect(runs).toMatchObject([
    { outcome: "interrupted", messageId: third.id, preview: null },
    { outcome: "failed", messageId: failure.id, preview: "Mail is unavailable" },
    { outcome: "done", messageId: answer.id, preview: "Three new messages" },
  ]);
  expect(JSON.stringify(runs)).not.toContain(r.prompt);
});

test("upgrading restores known outcomes without guessing between tied runs or recreating removed reminders", () => {
  const db = new Database(":memory:");
  try {
    runMigrations(db, ROUTINE_HISTORY_VERSION - 1);
    db.exec(`
      INSERT INTO gond_routines (id, bot_id, name, cron, prompt, created_at, updated_at)
        VALUES ('r', 'b', 'Watch', '* * * * *', 'Read', '1', '1');
      INSERT INTO gond_routine_runs (id, routine_id, status, started_at, finished_at) VALUES
        ('old', 'r', 'done', '1', '1'), ('quiet', 'r', 'done', '2', '2'),
        ('a', 'r', 'done', '3', '3'), ('b', 'r', 'done', '3', '3'), ('setup', 'r', 'failed', '4', '4');
      INSERT INTO gond_routine_history (bot_id, routine_id, outcome, occurred_at) VALUES
        ('b', 'r', 'quiet', '2'), ('b', 'r', 'unchanged', '3'), ('b', 'r', 'account', '4'),
        ('b', 'r', 'backoff', '4'), ('b', 'r', 'overlap', '5'), ('b', 'removed', 'overlap', '6');
    `);
    runMigrations(db);
    expect(db.query("SELECT COALESCE(outcome, status) FROM gond_routine_runs ORDER BY finished_at").values().flat())
      .toEqual(["done", "quiet", "done", "done", "account", "overlap"]);
  } finally {
    db.close();
  }
});

test("large histories page through ties, stay put as runs arrive and filter by the routine's local day", () => {
  const b = bot("Archive");
  const r = createRoutine(b.id, { ...schedule, timezone: "America/Chicago" });
  const db = ensureDatabase();
  const insert = db.query("INSERT INTO gond_routine_runs (id, routine_id, status, started_at, finished_at) VALUES (?, ?, ?, ?, ?)");
  const hour = (i: number) => new Date(Date.parse("2026-03-08T06:00:00Z") + i * 3_600_000).toISOString();
  db.transaction(() => {
    for (let i = -1; i <= 5000; i++) {
      const at = hour(Math.min(i, 4986));
      insert.run(`run-${i}`, r.id, [-1, 0, 22, 23].includes(i) ? "failed" : "done", at, at);
    }
  })();
  const first = routineHistory(r, b.threadId);
  expect(first.runs).toHaveLength(12);
  expect(first.before).toBe("run-4989");
  insert.run("new", r.id, "done", hour(5001), hour(5001));
  const second = routineHistory(r, b.threadId, { before: first.before! });
  expect(second.before).toBe("run-4977");
  expect(second.runs.filter((run) => run.at === hour(4986))).toHaveLength(3);
  const day = "2026-03-08";
  const failed = routineHistory(r, b.threadId, { day, failed: true });
  expect(failed.runs.map((run) => run.at)).toEqual([hour(22), hour(0)]);
  expect(failed.before).toBeNull();
  const morning = routineHistory(r, b.threadId, { day, before: routineHistory(r, b.threadId, { day }).before! });
  expect(morning.runs).toHaveLength(11);
  expect(morning.runs.at(-1)?.at).toBe(hour(0));
  expect(morning.before).toBeNull();
});

test("stopping a handoff leaves a second tree using the same teammate alone", async () => {
  const planner = bot("Planner"), shared = bot("Research"), billing = bot("Billing"), writer = bot("Writer");
  const give = (from: Bot, to: Bot, brief: string, parentId: string | null = null) => {
    const posted = postMessage({ threadId: to.threadId, author: from.id, fromThreadId: from.threadId, body: brief });
    return createDelegation({ fromBotId: from.id, fromThreadId: from.threadId, toBotId: to.id, toThreadId: to.threadId, messageId: posted.id, brief, parentId });
  };
  const trip = give(planner, shared, "Trip");
  const itinerary = give(shared, writer, "Itinerary", trip.id);
  const invoice = give(billing, shared, "Invoice");
  const totals = give(shared, writer, "Totals", invoice.id);
  const separate = give(shared, writer, "Separate");
  const follow = (name: string, delegationId: string) => createFollowUp({ botId: shared.id, threadId: shared.threadId, note: name, dueAt: later(1), delegationId });
  follow("Trip", trip.id);
  follow("Invoice", invoice.id);
  const delivery = give(shared, writer, "Send receipt", invoice.id);
  await reportBack(writer, getMessage(delivery.messageId)!, "Sent", false);
  const receipt = getDelegation(delivery.id)!.resultMessageId!;
  const directions = give(shared, writer, "Directions", trip.id);
  await reportBack(writer, getMessage(directions.messageId)!, "Sent", false);
  const route = getDelegation(directions.id)!.resultMessageId!;
  const note = (delegationId: string) => postMessage({ threadId: writer.threadId, author: shared.id, body: "Check", fromThreadId: shared.threadId, delegationId });
  const tripNote = note(trip.id), invoiceNote = note(invoice.id);
  await stopThread(planner.threadId);
  expect([trip, itinerary, invoice, totals, separate].map((d) => getDelegation(d.id)?.status)).toEqual(["cancelled", "cancelled", "open", "open", "open"]);
  const pending = (id: string) => Boolean(ensureDatabase().query("SELECT 1 FROM gond_messages WHERE id = ? AND answered_at IS NULL").get(id));
  expect([itinerary.messageId, route, tripNote.id].some(pending)).toBe(false);
  expect([totals.messageId, separate.messageId, receipt, invoiceNote.id].every(pending)).toBe(true);
  expect(listFollowUps(shared.id).map((f) => f.note)).toEqual(["Invoice"]);
});

test("a result cannot be delivered without closing its handoff", async () => {
  const from = bot("Lead"), to = bot("Worker");
  const brief = postMessage({ threadId: to.threadId, author: from.id, fromThreadId: from.threadId, body: "Check" });
  const work = createDelegation({ fromBotId: from.id, fromThreadId: from.threadId, toBotId: to.id, toThreadId: to.threadId, messageId: brief.id, brief: brief.body });
  ensureDatabase().exec("CREATE TEMP TRIGGER fail_finish BEFORE UPDATE ON gond_delegations BEGIN SELECT RAISE(ABORT, 'test interruption'); END");
  await expect(reportBack(to, brief, "Done", false)).rejects.toThrow("test interruption");
  reopen();
  expect(listMessages(from.threadId)).toHaveLength(0);
  expect(getDelegation(work.id)?.status).toBe("open");
  await reportBack(to, brief, "Done", false);
  await reportBack(to, brief, "Done", false);
  expect(listMessages(from.threadId).map((m) => m.id)).toEqual([getDelegation(work.id)?.resultMessageId!]);
});

test("retried messages reuse a receipt across restarts, scoped to a thread and one deliberate send", async () => {
  const one = bot("One"), two = bot("Two");
  const app = new Hono<{ Variables: { profile: string } }>();
  app.use("*", async (c, next) => { c.set("profile", owner); await next(); });
  app.route("/", threadsRoutes());
  const send = (b: Bot, clientMessageId: string, body = "Hi") => app.request(`/threads/${b.threadId}/messages`, { method: "POST", body: JSON.stringify({ body, clientMessageId }) });
  const read = async (res: Response) => {
    expect(res.status).toBe(201);
    return ((await res.json()) as { message: Message }).message;
  };
  const first = await read(await send(one, "send-a"));
  reopen();
  expect((await read(await send(one, "send-a"))).id).toBe(first.id);
  expect((await send(one, "send-a", "Different")).status).toBe(409);
  expect((await read(await send(one, "send-b"))).id).not.toBe(first.id);
  expect((await read(await send(two, "send-a"))).id).not.toBe(first.id);
  expect(listMessages(one.threadId)).toHaveLength(2);
  const upload = async () => {
    const form = new FormData();
    form.set("clientMessageId", "send-file");
    form.set("replyTo", first.id);
    form.append("files", new File(["contents"], "a.txt", { type: "text/plain" }));
    return read(await app.request(`/threads/${one.threadId}/messages`, { method: "POST", body: form }));
  };
  const [a, b] = await Promise.all([upload(), upload()]);
  expect(a.id).toBe(b.id);
  expect(a.attachments).toHaveLength(1);
  expect(ensureDatabase().query("SELECT COUNT(*) AS n FROM gond_attachments").get()).toEqual({ n: 1 });
  let steers = 0;
  activeTurns().set("retry", { botId: one.id, threadId: one.threadId, userId: owner, messageId: first.id, route: "person", controller: new AbortController(), startedAt: Date.now(), steer: async () => { steers++; return true; } });
  try {
    const sent = await read(await send(one, "steer"));
    const card = pause(one, first.id);
    expect((await read(await send(one, "steer"))).id).toBe(sent.id);
    expect(steers).toBe(1);
    expect(getApproval(card)?.outcome).toBe("paused");
  } finally {
    activeTurns().delete("retry");
  }
});

function separateProcess(directory: string, source: string) {
  const child = Bun.spawnSync([process.execPath, "-e", source], {
    cwd: join(import.meta.dir, ".."),
    env: { ...process.env, GOND_DATA_DIR: directory },
    timeout: 12_000,
  });
  if (child.exitCode !== 0) throw new Error(child.stderr.toString());
  return child.stdout.toString().trim().split("\n").at(-1);
}

test("a second process reconciles a saved reply once and leaves the next queued message available", () => {
  const b = bot("Restart");
  const r = createRoutine(b.id, schedule);
  runDueRoutines(later(2));
  const [first] = claimPendingMessages("lost", () => 1);
  deliverReply(b, getThread(b.threadId)!, first!, "Saved");
  const next = postMessage({ threadId: b.threadId, author: "you", body: "Next" });
  closeDb();
  const restart = `
    import {ensureDatabase} from "./src/db/init.ts";
    const db = ensureDatabase();
    console.log(db.query("SELECT count(*) AS n FROM gond_routine_history WHERE outcome='done'").get().n);
  `;
  expect(separateProcess(dir, restart)).toBe("1");
  expect(separateProcess(dir, restart)).toBe("1");
  const db = reopen();
  expect(db.query("SELECT status FROM gond_routine_runs WHERE routine_id=?").get(r.id)).toEqual({ status: "done" });
  expect(listMessages(b.threadId).filter((m) => m.body === "Saved")).toHaveLength(1);
  expect(claimPendingMessages("new", () => 10).map((m) => m.id)).toEqual([next.id]);
});

test("an app send accepted just before a disconnect is never blindly repeated", async () => {
  const b = bot("Send");
  const request = postMessage({ threadId: b.threadId, author: "you", body: "Send this" });
  const scope = { messageId: request.id, botId: b.id };
  const tool = "GMAIL_SEND_EMAIL";
  const input = { recipient: "test@example.org", text: "demo" };
  let sent = 0;
  const send = async () => { sent++; return { successful: true, logId: "receipt_1" }; };
  claimPendingMessages("lost", () => 1);
  rememberStep(request.id, "Prepared message");
  await expect(sendOnce(scope, tool, input, async () => { await send(); throw new Error("connection lost"); })).rejects.toThrow("connection lost");
  reopen();
  expect(takeInterrupted(request.id)).toContain("Prepared message");
  await expect(sendOnce(scope, tool, { text: "demo", recipient: input.recipient }, send)).rejects.toThrow("uncertain");
  expect(sent).toBe(1);
  const other = { ...scope, messageId: postMessage({ threadId: b.threadId, author: "you", body: "Send again" }).id };
  await sendOnce(other, tool, input, send);
  reopen();
  expect(previousWrite(other, tool, input)).toContain("receipt_1");
  await expect(sendOnce(other, tool, input, send)).rejects.toThrow("already succeeded");
  expect(sent).toBe(2);
});

test("a write edited on the approval card blocks retries of both versions even before confirmation", async () => {
  const b = bot("Review");
  const scope = { botId: b.id, messageId: postMessage({ threadId: b.threadId, author: "you", body: "Send this" }).id };
  const tool = "GMAIL_SEND_EMAIL";
  const original = { body: "Original" };
  const edited = { body: "Edited" };
  const response = Promise.withResolvers<{ successful: boolean; logId: string }>();
  const pending = sendOnce({ ...scope, original }, tool, edited, () => response.promise);
  const before = previousWrite(scope, tool, original);
  response.resolve({ successful: true, logId: "edited_1" });
  await pending;
  expect(before).toContain("uncertain");
  reopen();
  expect(previousWrite(scope, tool, original)).toContain("edited_1");
  expect(previousWrite(scope, tool, edited)).toContain("edited_1");
  const other = { body: "Different" };
  await expect(sendOnce({ ...scope, original }, tool, other, async () => ({ successful: true }))).rejects.toThrow("already succeeded");
  expect(previousWrite(scope, tool, other)).toBeNull();
});

const history = (routine: string) => (ensureDatabase().query("SELECT outcome FROM gond_routine_history WHERE routine_id = ? ORDER BY rowid").all(routine) as { outcome: string }[]).map((r) => r.outcome);

test("consecutive failures slow scheduled checks, with bounded account delays and a reset after success or editing", () => {
  const b = bot("Backoff");
  const r = createRoutine(b.id, schedule);
  const run = (minutes: number, result: boolean | "account") => {
    const at = later(minutes);
    runDueRoutines(at);
    const id = listMessages(b.threadId).at(-1)!.id;
    finishRoutineRun(id, result, at);
    finishRoutineRun(id, result, at);
  };
  run(2, false);
  run(4, false);
  run(6, false);
  reopen();
  runDueRoutines(later(50));
  expect(listMessages(b.threadId)).toHaveLength(3);
  run(68, false);
  expect(Date.parse(getRoutine(r.id)!.nextRunAt!)).toBeGreaterThan(later(300).getTime());
  run(310, true);
  run(312, false);
  expect(listMessages(b.threadId)).toHaveLength(6);
  run(314, "account");
  expect(getRoutine(r.id)).toMatchObject({ failures: 2, retryAt: expect.any(String) });
  expect(routineHistory(r, b.threadId).runs.map((entry) => entry.outcome)).toEqual(["account", "failed", "done", "failed", "failed", "failed", "failed"]);
  runDueRoutines(later(390));
  expect(listMessages(b.threadId)).toHaveLength(7);
  expect(history(r.id).filter((s) => s === "backoff")).toHaveLength(3);
  updateRoutine(r.id, { prompt: "Try corrected settings" });
  run(391, true);
  expect(listMessages(b.threadId)).toHaveLength(8);
});

test("reminder cleanup keeps bounded outcomes without saving prompts, including quiet runs and overlap", () => {
  const b = bot("History");
  const reminder = createRoutine(b.id, { ...schedule, once: true });
  runDueRoutines(later(2));
  finishRoutineRun(listMessages(b.threadId)[0]!.id, true);
  const r = createRoutine(b.id, schedule);
  runDueRoutines(later(4));
  runDueRoutines(later(6));
  finishRoutineRun(listMessages(b.threadId).at(-1)!.id, "quiet");
  runDueRoutines(later(8));
  finishRoutineRun(listMessages(b.threadId).at(-1)!.id, false);
  const db = reopen();
  expect(getRoutine(reminder.id)).toBeNull();
  expect(history(reminder.id)).toEqual(["done"]);
  expect(history(r.id)).toEqual(["overlap", "quiet", "failed"]);
  runDueRoutines(later(10));
  for (let i = 11; i < 117; i++) runDueRoutines(later(i));
  const rows = db.query("SELECT * FROM gond_routine_history").all();
  expect(rows).toHaveLength(100);
  expect(JSON.stringify(rows)).not.toContain(schedule.prompt);
});

test("a scheduled Gmail watch skips only a complete unchanged read and keeps the last successful snapshot on error", async () => {
  const b = bot("Inbox");
  const r = createRoutine(b.id, { ...schedule, watch: true, prompt: "Check my Gmail inbox for unread emails." });
  saveConnection(owner, { toolkit: "gmail", accountId: "fixture", name: "Gmail", status: "active" });
  let calls = 0;
  const check = async (minutes: number, read: () => Promise<unknown>, success = true) => {
    runDueRoutines(later(minutes));
    const m = listMessages(b.threadId).at(-1)!;
    const signal = await checkWatch(m.id, owner, new AbortController().signal, read);
    if (!signal?.unchanged) calls++;
    finishRoutineRun(m.id, signal?.unchanged ? "unchanged" : success ? "quiet" : false, later(minutes), signal?.snapshot);
  };
  const mail = async () => ({ messages: [{ messageId: "A" }, { messageId: "B" }] });
  await check(2, mail);
  reopen();
  await check(4, async () => ({ messages: ["B", "A"] }));
  expect(calls).toBe(1);
  await check(6, async () => { throw new Error("timeout"); });
  await check(8, async () => ({ messages: ["A", "B"], nextPageToken: "more" }));
  await check(10, async () => ({ messages: [] }), false);
  await check(12, mail);
  expect(calls).toBe(4);
  expect(history(r.id)).toEqual(["quiet", "unchanged", "quiet", "quiet", "failed", "unchanged"]);
  updateRoutine(r.id, { prompt: "Check my Gmail inbox for unread emails and remind me every hour" });
  await check(14, async () => { throw new Error("unexpected precheck"); });
  expect(calls).toBe(5);
});

test("the dispatcher can close an unchanged inbox watch without a model and an edited job cannot skip a queued prompt", async () => {
  const b = bot("Watcher");
  const prompt = "Check my Gmail inbox for unread emails.";
  const r = createRoutine(b.id, { ...schedule, watch: true, prompt });
  saveConnection(owner, { toolkit: "gmail", accountId: "fixture", name: "Gmail", status: "active" });
  const read = spyOn(composio, "executeAction").mockResolvedValue({ messages: ["one"] });
  try {
    runDueRoutines(later(1));
    const first = listMessages(b.threadId)[0]!;
    const initial = await checkWatch(first.id, owner, new AbortController().signal);
    expect(initial?.unchanged).toBe(false);
    finishRoutineRun(first.id, "quiet", later(1), initial!.snapshot);
    runDueRoutines(later(3));
    const second = listMessages(b.threadId)[0]!;
    await botTurn(b, getThread(b.threadId)!, second);
    expect(read).toHaveBeenCalledTimes(2);
    expect(history(r.id)).toEqual(["quiet", "unchanged"]);
    expect(listMessages(b.threadId)).toHaveLength(0);
    updateRoutine(r.id, { prompt: "Check for unread mail and send a daily report." });
    runDueRoutines(later(5));
    const queued = listMessages(b.threadId)[0]!;
    updateRoutine(r.id, { prompt });
    expect(await checkWatch(queued.id, owner, new AbortController().signal)).toBeNull();
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    read.mockRestore();
  }
});

test("a fresh process restores the database and matching key and can read the original records", async () => {
  const b = bot("Restore");
  createRoutine(b.id, schedule);
  postMessage({ threadId: b.threadId, author: "you", body: "Hello" });
  setSecret(owner, "RESTORE_TEST", "test-only");
  const backup = await createBackup();
  const restored = join(dir, "restore");
  mkdirSync(restored);
  copyFileSync(backupFile(backup.name)!, join(restored, "gond.db"));
  if (existsSync(join(dir, "secret.key"))) copyFileSync(join(dir, "secret.key"), join(restored, "secret.key"));
  const result = separateProcess(restored, `
    import {ensureDatabase} from "./src/db/init.ts";
    import {readSecret} from "./src/data/secrets.ts";
    import {listBots} from "./src/data/bots.ts";
    import {listMessages} from "./src/data/threads.ts";
    import {listRoutines} from "./src/data/routines.ts";
    const db = ensureDatabase();
    const b = listBots({userId:"reliability"})[0];
    console.log(JSON.stringify([db.query("PRAGMA integrity_check").get().integrity_check, db.query("PRAGMA foreign_key_check").all().length, b.name, listMessages(b.threadId)[0].body, listRoutines(b.id)[0].name, readSecret("reliability","RESTORE_TEST") === "test-only"]));
  `);
  expect(JSON.parse(result!)).toEqual(["ok", 0, "Restore", "Hello", schedule.name, true]);
});
