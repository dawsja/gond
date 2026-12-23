import { createHash } from "node:crypto";
import { executeAction } from "./composio.ts";
import { getConnection } from "./data/settings.ts";
import { ensureDatabase } from "./db/init.ts";

const inboxOnly = /^(?:check(?: my gmail inbox)? for|(?:tell|notify|alert) me (?:about|of)) (?:new )?unread (?:emails?|messages?)(?: in (?:my )?gmail(?: inbox)?)?[.!]?$/i;
const limit = 50;

function inboxIds(raw: unknown): string[] | null {
  if (!raw || typeof raw !== "object") return null;
  const page = raw as Record<string, unknown>;
  if (page.nextPageToken || page.next_page_token || page.error || page.has_more || page.hasMore || !Array.isArray(page.messages) || page.messages.length >= limit) return null;
  const estimate = page.resultSizeEstimate ?? page.result_size_estimate;
  if (estimate != null && Number(estimate) !== page.messages.length) return null;
  const ids: string[] = [];
  for (const row of page.messages) {
    const id = typeof row === "string" ? row : row?.messageId ?? row?.id;
    if (typeof id !== "string" || !id.trim() || ids.includes(id)) return null;
    ids.push(id);
  }
  return ids.sort();
}

export async function checkWatch(messageId: string, userId: string, signal: AbortSignal, read = executeAction) {
  const current = () => ensureDatabase().query(`SELECT r.prompt, r.watch_snapshot FROM gond_routines r
    JOIN gond_routine_runs x ON x.routine_id = r.id JOIN gond_messages m ON m.id = x.message_id
    WHERE m.id = ? AND x.status = 'started' AND x.scheduled = 1 AND r.watch = 1 AND r.once = 0
      AND r.skill_id IS NULL AND r.event IS NULL AND m.body = '[Watch: ' || r.name || '] ' || r.prompt`)
    .get(messageId) as { prompt: string; watch_snapshot: string | null } | null;
  const watch = current();
  if (!watch || !inboxOnly.test(watch.prompt.trim()) || !/\bgmail inbox\b/i.test(watch.prompt)) return null;
  const account = getConnection(userId, "gmail");
  if (account?.status !== "active" || signal.aborted) return null;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  try {
    const result = await Promise.race([
      read(userId, "GMAIL_FETCH_EMAILS", { query: "in:inbox is:unread", ids_only: true, max_results: limit }, "gmail"),
      new Promise<null>((resolve) => deadline.addEventListener("abort", () => resolve(null), { once: true })),
    ]);
    const ids = inboxIds(result);
    const active = getConnection(userId, "gmail");
    if (!ids || deadline.aborted || active?.status !== "active" || active.accountId !== account.accountId || current()?.prompt !== watch.prompt) return null;
    const snapshot = createHash("sha256").update(JSON.stringify([account.accountId, watch.prompt, ids])).digest("hex");
    return { snapshot, unchanged: snapshot === watch.watch_snapshot };
  } catch {
    return null;
  }
}
