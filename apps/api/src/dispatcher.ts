import { botOwner, getBot } from "./data/bots.ts";
import { claimDueFollowUps } from "./data/follow-ups.ts";
import { claimDueRoutines, insertRoutineRun } from "./data/routines.ts";
import { ensureDatabase, transaction } from "./db/init.ts";
import { runDueCheckIns } from "./check-ins.ts";
import { TURNS_PER_PERSON } from "./config.ts";
import { claimPendingMessages, insertMessage, releaseClaim } from "./data/threads.ts";
import { randomString } from "./ids.ts";
import { activeTurns, answerMessage, computerAway, needsComputer } from "./responder.ts";
import { chaseStalledDelegations } from "./nudges.ts";
import { expireTeachingFrames } from "./data/teachings.ts";
import { isUpdating } from "./updater.ts";
import { settingsChanged, subscribe, threadChanged } from "./events.ts";
import { runDueShoppingChecks } from "./shopping.ts";
import { expireDueCheckouts } from "./data/shopping.ts";
import { retireLapsedCards } from "./approvals.ts";
import { runScheduledRetention } from "./backup.ts";
import { runDetailReminders } from "./details.ts";
import { keepListening } from "./triggers.ts";

type State = { timer: ReturnType<typeof setInterval> | null; owner: string; ticking: boolean; lastChase: number; woken: boolean; stopped: boolean; unsubscribe: (() => void) | null };
const holder = globalThis as typeof globalThis & { __gondDispatcher?: State };

function state(): State {
  return (holder.__gondDispatcher ??= { timer: null, owner: randomString(8), ticking: false, lastChase: 0, woken: false, stopped: false, unsubscribe: null });
}

const TICK_MS = 2_000;

export function startDispatcher(options: { intervalMs?: number } = {}) {
  const current = state();
  if (current.timer) return;
  current.stopped = false;
  current.timer = setInterval(() => void tick(), options.intervalMs ?? TICK_MS);
  // A new message, or a bot coming free, is picked up at once; the interval is only the fallback.
  current.unsubscribe = subscribe((event) => {
    if (event.topic === "thread" || (event.topic === "activity" && event.line === null)) wake();
  });
  console.info("[gond] Dispatcher started");
}

export function stopDispatcher() {
  const current = state();
  current.stopped = true;
  if (current.timer) {
    clearInterval(current.timer);
    current.timer = null;
  }
  current.unsubscribe?.();
  current.unsubscribe = null;
}

function wake() {
  const current = state();
  if (current.woken || current.stopped) return;
  current.woken = true;
  setTimeout(() => {
    current.woken = false;
    if (!current.stopped) void tick();
  }, 0);
}

export function runDueRoutines(at = new Date()) {
  const skipped = new Set<string>();
  const changed = transaction((db) => {
    const threads = new Map<string, string>();
    for (const routine of claimDueRoutines(at, skipped)) {
      const bot = getBot(routine.botId);
      if (!bot) continue;
      insertRoutineRun(db, routine, bot.threadId, "schedule");
      threads.set(bot.threadId, bot.userId);
    }
    return threads;
  });
  for (const id of changed.keys()) threadChanged(id);
  for (const owner of new Set([...changed.values(), ...Array.from(skipped, botOwner)])) settingsChanged(owner);
}

export function runDueFollowUps(at = new Date()) {
  const changed = transaction((db) => {
    const threads = new Set<string>();
    for (const followUp of claimDueFollowUps(at)) {
      insertMessage(db, { threadId: followUp.threadId, author: "system", kind: "prompt", delegationId: followUp.delegationId, body: followUpPrompt(followUp.note, followUp.createdAt) });
      threads.add(followUp.threadId);
    }
    return threads;
  });
  for (const id of changed) threadChanged(id);
}

function followUpPrompt(note: string, setAt: string): string {
  return `The follow-up you set at ${setAt} is due: ${note}\n\nSee where it stands (list_handoffs and read_conversation tell you what your teammates did) and carry the work on. If you still have to wait, set another follow_up; if it's finished, tell the person.`;
}

async function tick() {
  const current = state();
  if (current.ticking || current.stopped) return;
  current.ticking = true;
  try {
    const at = new Date();
    const due = ensureDatabase().query(`SELECT
      EXISTS(SELECT 1 FROM gond_routines WHERE enabled = 1 AND next_run_at <= ?1) AS routines,
      EXISTS(SELECT 1 FROM gond_follow_ups WHERE fired_at IS NULL AND due_at <= ?1) AS followUps`).get(at.toISOString()) as { routines: number; followUps: number };
    if (due.routines) runDueRoutines(at);
    if (due.followUps) runDueFollowUps(at);
    expireDueCheckouts();
    if (!isUpdating() && !computerAway()) runDueShoppingChecks();
    if (Date.now() - current.lastChase > 60_000) {
      current.lastChase = Date.now();
      chaseStalledDelegations();
      expireTeachingFrames();
      retireLapsedCards();
      runDetailReminders();
      runScheduledRetention();
      keepListening();
      if (!isUpdating() && !computerAway()) runDueCheckIns();
    }

    if (isUpdating()) return;
    // While the computer is away only bots that run on it wait; the API's own engines answer without it.
    const away = computerAway();
    const busy = new Map<string, number>();
    for (const turn of activeTurns().values()) busy.set(turn.userId, (busy.get(turn.userId) ?? 0) + 1);
    const messages = claimPendingMessages(current.owner, (userId) => (away && needsComputer(userId) ? 0 : TURNS_PER_PERSON - (busy.get(userId) ?? 0)));
    for (const message of messages) {
      void answerMessage(message).catch((error: unknown) => {
        console.error(`[gond] answering ${message.id} failed:`, error);
        releaseClaim(message.id);
      });
    }
  } catch (error) {
    console.error("[gond] dispatcher tick failed:", error);
  } finally {
    current.ticking = false;
  }
}
