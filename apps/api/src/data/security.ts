import type { SecurityEvent, SecuritySettings, SecuritySettingsPatch } from "@gond/shared";
import { ensureDatabase, transaction } from "../db/init.ts";
import { emit } from "../events.ts";
import { newId, now } from "../ids.ts";

const MAX_EVENTS_PER_USER = 500;

type SettingsRow = { mail_privacy: number; hide_hidden_email_text: number; updated_at: string };

function settingsOf(row: SettingsRow): SecuritySettings {
  return { mailPrivacy: row.mail_privacy === 1, hideHiddenEmailText: row.hide_hidden_email_text === 1, updatedAt: row.updated_at };
}

export function getSecuritySettings(userId: string): SecuritySettings {
  const row = ensureDatabase()
    .query("SELECT mail_privacy, hide_hidden_email_text, updated_at FROM gond_security_settings WHERE user_id = ?")
    .get(userId) as SettingsRow | null;
  return row ? settingsOf(row) : { mailPrivacy: true, hideHiddenEmailText: true, updatedAt: null };
}

export function updateSecuritySettings(userId: string, { mailPrivacy, hideHiddenEmailText }: SecuritySettingsPatch): SecuritySettings {
  const value = (setting: boolean | undefined) => setting === undefined ? null : Number(setting);
  const row = ensureDatabase()
    .query(`INSERT INTO gond_security_settings (user_id, updated_at, mail_privacy, hide_hidden_email_text)
            VALUES ($userId, $updatedAt, COALESCE($mailPrivacy, 1), COALESCE($hideHiddenEmailText, 1))
            ON CONFLICT(user_id) DO UPDATE SET updated_at = excluded.updated_at,
              mail_privacy = COALESCE($mailPrivacy, mail_privacy),
              hide_hidden_email_text = COALESCE($hideHiddenEmailText, hide_hidden_email_text)
            RETURNING mail_privacy, hide_hidden_email_text, updated_at`)
    .get({ $userId: userId, $updatedAt: now(), $mailPrivacy: value(mailPrivacy), $hideHiddenEmailText: value(hideHiddenEmailText) }) as SettingsRow;
  emit({ topic: "security", userId });
  return settingsOf(row);
}

type NewMailPrivacyEvent = { userId: string; botId?: string; threadId?: string; tool: string; source?: string; reason: string };

export function recordMailPrivacyEvent(input: NewMailPrivacyEvent): void {
  transaction((db) => {
    db.query(`INSERT INTO gond_security_events (id, user_id, bot_id, thread_id, category, tool, source, verdict, reason, created_at)
              VALUES (?, ?, ?, ?, 'mail_privacy', ?, ?, 'withheld', ?, ?)`)
      .run(newId("se"), input.userId, input.botId ?? null, input.threadId ?? null, input.tool, input.source ?? null, input.reason.slice(0, 1000), now());
    db.query(`DELETE FROM gond_security_events
              WHERE user_id = ? AND category = 'mail_privacy' AND id NOT IN (
                SELECT id FROM gond_security_events WHERE user_id = ? AND category = 'mail_privacy'
                ORDER BY created_at DESC, rowid DESC LIMIT ?
              )`)
      .run(input.userId, input.userId, MAX_EVENTS_PER_USER);
  });
  emit({ topic: "security", userId: input.userId });
}

export function listSecurityEvents(userId: string, limit = 100): SecurityEvent[] {
  const bounded = Math.min(Math.max(Math.floor(limit) || 100, 1), MAX_EVENTS_PER_USER);
  return ensureDatabase()
    .query(`SELECT id, bot_id AS botId, thread_id AS threadId, category, tool, source, verdict, reason, created_at AS createdAt
            FROM gond_security_events WHERE user_id = ? AND category = 'mail_privacy'
            ORDER BY created_at DESC, rowid DESC LIMIT ?`)
    .all(userId, bounded) as SecurityEvent[];
}

export function clearSecurityEvents(userId: string): void {
  const removed = ensureDatabase().query("DELETE FROM gond_security_events WHERE user_id = ? AND category = 'mail_privacy'").run(userId).changes;
  if (removed > 0) emit({ topic: "security", userId });
}
