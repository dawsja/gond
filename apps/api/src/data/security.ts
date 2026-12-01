import {
  CHECKER_MODES,
  DEFAULT_SECURITY_SETTINGS,
  SECURITY_EVENT_CATEGORIES,
  SECURITY_EVENT_VERDICTS,
  SECURITY_STRICTNESS,
  type CheckerMode,
  type SecurityEvent,
  type SecurityEventCategory,
  type SecurityEventVerdict,
  type SecuritySettings,
  type SecuritySettingsPatch,
  type SecurityStrictness,
} from "@gond/shared";
import { ensureDatabase, transaction } from "../db/init.ts";
import { emit } from "../events.ts";
import { newId, now } from "../ids.ts";

const MAX_EVENTS_PER_USER = 500;

type SettingsRow = {
  user_id: string;
  checker_mode: string;
  checker_model: string | null;
  strictness: string;
  mail_privacy: number;
  memory_guard: number;
  observer_triggers: number;
  allow_private_network_hosts: string;
  updated_at: string;
};

type EventRow = {
  id: string;
  user_id: string;
  bot_id: string | null;
  thread_id: string | null;
  category: string;
  tool: string | null;
  source: string | null;
  verdict: string;
  reason: string;
  basis: string | null;
  created_at: string;
};

function parseHostList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((entry): entry is string => typeof entry === "string").map((entry) => entry.trim()).filter(Boolean))];
  } catch {
    return [];
  }
}

function toCheckerMode(value: string): CheckerMode {
  return (CHECKER_MODES as readonly string[]).includes(value) ? (value as CheckerMode) : DEFAULT_SECURITY_SETTINGS.checkerMode;
}

function toStrictness(value: string): SecurityStrictness {
  return (SECURITY_STRICTNESS as readonly string[]).includes(value) ? (value as SecurityStrictness) : DEFAULT_SECURITY_SETTINGS.strictness;
}

function toCategory(value: string): SecurityEventCategory {
  return (SECURITY_EVENT_CATEGORIES as readonly string[]).includes(value) ? (value as SecurityEventCategory) : "action_check";
}

function toVerdict(value: string): SecurityEventVerdict {
  return (SECURITY_EVENT_VERDICTS as readonly string[]).includes(value) ? (value as SecurityEventVerdict) : "blocked";
}

function toSettings(row: SettingsRow): SecuritySettings {
  return {
    checkerMode: toCheckerMode(row.checker_mode),
    checkerModel: row.checker_model || null,
    strictness: toStrictness(row.strictness),
    mailPrivacy: row.mail_privacy === 1,
    memoryGuard: row.memory_guard === 1,
    observerTriggers: row.observer_triggers === 1,
    allowPrivateNetworkHosts: parseHostList(row.allow_private_network_hosts),
    updatedAt: row.updated_at,
  };
}

function toEvent(row: EventRow): SecurityEvent {
  return {
    id: row.id,
    botId: row.bot_id,
    threadId: row.thread_id,
    category: toCategory(row.category),
    tool: row.tool,
    source: row.source,
    verdict: toVerdict(row.verdict),
    reason: row.reason,
    basis: row.basis,
    createdAt: row.created_at,
  };
}

export function getSecuritySettings(userId: string): SecuritySettings {
  const row = ensureDatabase().query("SELECT * FROM gond_security_settings WHERE user_id = ?").get(userId) as SettingsRow | null;
  return row ? toSettings(row) : { ...DEFAULT_SECURITY_SETTINGS, allowPrivateNetworkHosts: [] };
}

export function updateSecuritySettings(userId: string, patch: SecuritySettingsPatch): SecuritySettings {
  const current = getSecuritySettings(userId);
  const next: SecuritySettings = {
    checkerMode: patch.checkerMode ?? current.checkerMode,
    checkerModel: patch.checkerModel !== undefined ? patch.checkerModel : current.checkerModel,
    strictness: patch.strictness ?? current.strictness,
    mailPrivacy: patch.mailPrivacy ?? current.mailPrivacy,
    memoryGuard: patch.memoryGuard ?? current.memoryGuard,
    observerTriggers: patch.observerTriggers ?? current.observerTriggers,
    allowPrivateNetworkHosts:
      patch.allowPrivateNetworkHosts !== undefined
        ? [...new Set(patch.allowPrivateNetworkHosts.map((host) => host.trim()).filter(Boolean))]
        : current.allowPrivateNetworkHosts,
    updatedAt: now(),
  };
  ensureDatabase()
    .query(
      `INSERT INTO gond_security_settings (user_id, checker_mode, checker_model, strictness, mail_privacy, memory_guard, observer_triggers, allow_private_network_hosts, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         checker_mode = excluded.checker_mode,
         checker_model = excluded.checker_model,
         strictness = excluded.strictness,
         mail_privacy = excluded.mail_privacy,
         memory_guard = excluded.memory_guard,
         observer_triggers = excluded.observer_triggers,
         allow_private_network_hosts = excluded.allow_private_network_hosts,
         updated_at = excluded.updated_at`,
    )
    .run(
      userId,
      next.checkerMode,
      next.checkerModel,
      next.strictness,
      next.mailPrivacy ? 1 : 0,
      next.memoryGuard ? 1 : 0,
      next.observerTriggers ? 1 : 0,
      JSON.stringify(next.allowPrivateNetworkHosts),
      next.updatedAt,
    );
  emit({ topic: "security", userId });
  return next;
}

export type NewSecurityEvent = {
  userId: string;
  botId?: string | null;
  threadId?: string | null;
  category: SecurityEventCategory;
  tool?: string | null;
  source?: string | null;
  verdict: SecurityEventVerdict;
  reason: string;
  basis?: string | null;
};

export function recordSecurityEvent(input: NewSecurityEvent): SecurityEvent {
  const id = newId("se");
  const createdAt = now();
  const reason = input.reason.slice(0, 1000);
  const basis = input.basis ? input.basis.slice(0, 2000) : null;
  transaction((db) => {
    db.query(
      `INSERT INTO gond_security_events (id, user_id, bot_id, thread_id, category, tool, source, verdict, reason, basis, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, input.userId, input.botId ?? null, input.threadId ?? null, input.category, input.tool ?? null, input.source ?? null, input.verdict, reason, basis, createdAt);
    db.query(
      `DELETE FROM gond_security_events
       WHERE user_id = ? AND id NOT IN (
         SELECT id FROM gond_security_events WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
       )`,
    ).run(input.userId, input.userId, MAX_EVENTS_PER_USER);
  });
  emit({ topic: "security", userId: input.userId });
  return {
    id,
    botId: input.botId ?? null,
    threadId: input.threadId ?? null,
    category: input.category,
    tool: input.tool ?? null,
    source: input.source ?? null,
    verdict: input.verdict,
    reason,
    basis,
    createdAt,
  };
}

export function listSecurityEvents(userId: string, limit = 100): SecurityEvent[] {
  const bounded = Math.min(Math.max(Math.floor(limit) || 100, 1), MAX_EVENTS_PER_USER);
  const rows = ensureDatabase()
    .query("SELECT * FROM gond_security_events WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?")
    .all(userId, bounded) as EventRow[];
  return rows.map(toEvent);
}

export function clearSecurityEvents(userId: string): number {
  const removed = ensureDatabase().query("DELETE FROM gond_security_events WHERE user_id = ?").run(userId).changes;
  if (removed > 0) emit({ topic: "security", userId });
  return removed;
}
