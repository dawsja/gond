import { createHash } from "node:crypto";
import { ensureDatabase } from "./db/init.ts";

export type OwnerMessageEvidence = {
  id: string;
  at: string;
  text: string;
  canAuthorize: boolean;
  replyTo?: ReplyToEvidence;
};

export type ReplyToEvidence = {
  id: string;
  text: string;
  canAuthorize: false;
};

export type RoutineEvidence = {
  id: string;
  name: string;
  prompt: string;
  cron: string;
  timezone: string;
  mode: "observer" | "act";
  ownerApproved: boolean;
  canAuthorize: boolean;
  updatedAt: string;
};

export type StandingEvidence = {
  routineId: string;
  name: string;
  triggerSlug: string;
  prompt: string;
  ownerApproved: boolean;
  canAuthorize: boolean;
};

export type OwnerEvidenceBundle = {
  ownerMessages: OwnerMessageEvidence[];
  replyTo: ReplyToEvidence | null;
  routine: RoutineEvidence | null;
  standing: StandingEvidence | null;
  userRules: string[];
  ownerChatRevision: string;
  rulesRevision: string;
};

export type LoadOwnerEvidenceRequest = {
  userId: string;
  botId: string;
  threadId: string;
  origin: "interactive" | "routine" | "trigger" | "system";
  routineId?: string | null;
  nowMs?: number;
};

const MAX_OWNER_MESSAGES = 20;
const OWNER_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_OWNER_MESSAGE_CHARS = 4_000;
const MAX_REPLY_TO_CHARS = 2_000;

export function excerptText(text: string, limit: number): string {
  const chars = Array.from(text);
  if (chars.length <= limit) return text;
  const half = Math.floor(limit / 2);
  return `${chars.slice(0, half).join("")}\n...\n${chars.slice(-half).join("")}`;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

type RawOwnerMsgRow = {
  id: string;
  body: string;
  created_at: string;
  reply_to: string | null;
  approval_answer?: number | null;
  from_check_in?: number | null;
};

type RawAssistantRow = {
  id: string;
  body: string;
  created_at: string;
  withdrawn_at?: string | null;
};

type RawRoutineRow = {
  id: string;
  name: string;
  prompt: string;
  cron: string;
  timezone: string;
  event: string | null;
  owner_approved?: number | null;
  mode?: string | null;
  updated_at: string;
};

function parseTriggerSlug(rawEvent: string | null): string | null {
  if (!rawEvent) return null;
  try {
    const parsed = JSON.parse(rawEvent) as { slug?: unknown };
    return typeof parsed?.slug === "string" && parsed.slug.trim() ? parsed.slug.trim() : null;
  } catch {
    return null;
  }
}

export function getRulesRevision(botId: string): string {
  const db = ensureDatabase();
  const rows = db
    .query("SELECT id, rule, created_at FROM gond_approval_rules WHERE bot_id = ? ORDER BY created_at ASC, id ASC")
    .all(botId) as { id: string; rule: string; created_at: string }[];
  return sha256(JSON.stringify(rows));
}

export function getOwnerChatRevision(threadId: string): string {
  const db = ensureDatabase();
  try {
    const latest = db
      .query(
        "SELECT id, created_at, withdrawn_at FROM gond_messages WHERE thread_id = ? AND author = 'you' AND kind = 'message' ORDER BY created_at DESC, id DESC LIMIT 1",
      )
      .get(threadId) as { id: string; created_at: string; withdrawn_at: string | null } | null;
    const withdrawnCount = db
      .query(
        "SELECT COUNT(*) AS n FROM gond_messages WHERE thread_id = ? AND author = 'you' AND kind = 'message' AND withdrawn_at IS NOT NULL",
      )
      .get(threadId) as { n: number };
    return sha256(JSON.stringify({ latest, withdrawn: withdrawnCount.n }));
  } catch (error) {
    if (error instanceof Error && /no such column/i.test(error.message)) {
      const latest = db
        .query(
          "SELECT id, created_at FROM gond_messages WHERE thread_id = ? AND author = 'you' AND kind = 'message' ORDER BY created_at DESC, id DESC LIMIT 1",
        )
        .get(threadId) as { id: string; created_at: string } | null;
      return sha256(JSON.stringify({ latest, withdrawn: 0 }));
    }
    throw error;
  }
}

function queryOwnerMessages(threadId: string, sinceIso: string): RawOwnerMsgRow[] {
  const db = ensureDatabase();
  try {
    return db
      .query(
        `SELECT id, body, created_at, reply_to, approval_answer, from_check_in
         FROM gond_messages
         WHERE thread_id = ? AND author = 'you' AND kind = 'message'
           AND withdrawn_at IS NULL AND created_at >= ?
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
      )
      .all(threadId, sinceIso, MAX_OWNER_MESSAGES) as RawOwnerMsgRow[];
  } catch (error) {
    if (error instanceof Error && /no such column/i.test(error.message)) {
      return db
        .query(
          `SELECT id, body, created_at, reply_to
           FROM gond_messages
           WHERE thread_id = ? AND author = 'you' AND kind = 'message' AND created_at >= ?
           ORDER BY created_at DESC, id DESC
           LIMIT ?`,
        )
        .all(threadId, sinceIso, MAX_OWNER_MESSAGES) as RawOwnerMsgRow[];
    }
    throw error;
  }
}

function queryReplyTo(threadId: string, msg: RawOwnerMsgRow): ReplyToEvidence | null {
  const db = ensureDatabase();
  const minIso = new Date(Date.parse(msg.created_at) - OWNER_WINDOW_MS).toISOString();

  const findRow = (): RawAssistantRow | null => {
    try {
      if (msg.reply_to) {
        return db
          .query(
            `SELECT id, body, created_at, withdrawn_at
             FROM gond_messages
             WHERE id = ? AND thread_id = ? AND kind = 'message'
               AND author NOT IN ('you', 'routine', 'system')`,
          )
          .get(msg.reply_to, threadId) as RawAssistantRow | null;
      }
      return db
        .query(
          `SELECT id, body, created_at, withdrawn_at
           FROM gond_messages
           WHERE thread_id = ? AND kind = 'message'
             AND author NOT IN ('you', 'routine', 'system')
             AND created_at >= ? AND (created_at < ? OR (created_at = ? AND id < ?))
           ORDER BY created_at DESC, id DESC
           LIMIT 1`,
        )
        .get(threadId, minIso, msg.created_at, msg.created_at, msg.id) as RawAssistantRow | null;
    } catch (error) {
      if (error instanceof Error && /no such column/i.test(error.message)) {
        if (msg.reply_to) {
          return db
            .query(
              `SELECT id, body, created_at
               FROM gond_messages
               WHERE id = ? AND thread_id = ? AND kind = 'message'
                 AND author NOT IN ('you', 'routine', 'system')`,
            )
            .get(msg.reply_to, threadId) as RawAssistantRow | null;
        }
        return db
          .query(
            `SELECT id, body, created_at
             FROM gond_messages
             WHERE thread_id = ? AND kind = 'message'
               AND author NOT IN ('you', 'routine', 'system')
               AND created_at >= ? AND (created_at < ? OR (created_at = ? AND id < ?))
             ORDER BY created_at DESC, id DESC
             LIMIT 1`,
          )
          .get(threadId, minIso, msg.created_at, msg.created_at, msg.id) as RawAssistantRow | null;
      }
      throw error;
    }
  };

  const row = findRow();
  if (!row || row.withdrawn_at) return null;
  const text = row.body.trim();
  if (!text) return null;
  return {
    id: row.id,
    text: excerptText(text, MAX_REPLY_TO_CHARS),
    canAuthorize: false,
  };
}

function queryRoutine(routineId: string, botId: string): RawRoutineRow | null {
  const db = ensureDatabase();
  try {
    return db
      .query(
        `SELECT id, name, prompt, cron, timezone, event, owner_approved, mode, updated_at
         FROM gond_routines
         WHERE id = ? AND bot_id = ?`,
      )
      .get(routineId, botId) as RawRoutineRow | null;
  } catch (error) {
    if (error instanceof Error && /no such column/i.test(error.message)) {
      return db
        .query(
          `SELECT id, name, prompt, cron, timezone, event, updated_at
           FROM gond_routines
           WHERE id = ? AND bot_id = ?`,
        )
        .get(routineId, botId) as RawRoutineRow | null;
    }
    throw error;
  }
}

export function loadOwnerEvidence(req: LoadOwnerEvidenceRequest): OwnerEvidenceBundle {
  const db = ensureDatabase();
  const nowMs = req.nowMs ?? Date.now();
  const sinceIso = new Date(nowMs - OWNER_WINDOW_MS).toISOString();

  const rulesRows = db
    .query("SELECT rule FROM gond_approval_rules WHERE bot_id = ? ORDER BY created_at ASC, id ASC")
    .all(req.botId) as { rule: string }[];
  const userRules = rulesRows.map((row) => row.rule.trim()).filter(Boolean);
  const rulesRevision = getRulesRevision(req.botId);
  const chatRevision = getOwnerChatRevision(req.threadId);
  const ownerChatRevision = `${chatRevision}:${rulesRevision}`;

  let ownerMessages: OwnerMessageEvidence[] = [];
  let latestReplyTo: ReplyToEvidence | null = null;

  if (req.origin === "interactive") {
    const rawMessages = queryOwnerMessages(req.threadId, sinceIso).reverse();
    for (const row of rawMessages) {
      const trimmed = row.body.trim();
      if (!trimmed) continue;
      const canAuthorize = row.approval_answer !== 1 && row.from_check_in !== 1;
      const replyTo = queryReplyTo(req.threadId, row);
      ownerMessages.push({
        id: row.id,
        at: row.created_at,
        text: excerptText(trimmed, MAX_OWNER_MESSAGE_CHARS),
        canAuthorize,
        ...(replyTo ? { replyTo } : {}),
      });
    }
    latestReplyTo = ownerMessages.at(-1)?.replyTo ?? null;
  }

  let routine: RoutineEvidence | null = null;
  let standing: StandingEvidence | null = null;

  if ((req.origin === "routine" || req.origin === "trigger") && req.routineId) {
    const row = queryRoutine(req.routineId, req.botId);
    if (row) {
      const ownerApproved = row.owner_approved === 1;
      const mode: "observer" | "act" = row.mode === "act" ? "act" : "observer";
      const triggerSlug = parseTriggerSlug(row.event);

      if (triggerSlug) {
        standing = {
          routineId: row.id,
          name: row.name,
          triggerSlug,
          prompt: row.prompt,
          ownerApproved,
          canAuthorize: ownerApproved && mode === "act",
        };
      } else if (req.origin === "routine") {
        routine = {
          id: row.id,
          name: row.name,
          prompt: row.prompt,
          cron: row.cron,
          timezone: row.timezone,
          mode,
          ownerApproved,
          canAuthorize: ownerApproved,
          updatedAt: row.updated_at,
        };
      }
    }
  }

  return {
    ownerMessages,
    replyTo: latestReplyTo,
    routine,
    standing,
    userRules,
    ownerChatRevision,
    rulesRevision,
  };
}
