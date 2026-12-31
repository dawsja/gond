import {
  DEFAULT_ACCENT,
  DEFAULT_THINKING_ANIMATION,
  isAccent,
  isEmojiLevel,
  isReplyStyle,
  isThinkingAnimation,
  isWeatherPreference,
  type Accent,
  type EmojiLevel,
  type ReplyStyle,
  type ThinkingAnimation,
  type WeatherPreference,
} from "@gond/shared";
import { ensureDatabase } from "../db/init.ts";
import { emit, settingsChanged } from "../events.ts";
import { now } from "../ids.ts";
import { personOf, profileIds } from "./profiles.ts";
import { nextRun } from "./routines.ts";
import { getSettings } from "./settings.ts";


function validTimezone(timezone: unknown): timezone is string {
  if (typeof timezone !== "string" || !timezone || timezone.length > 64) return false;
  try {
    Intl.DateTimeFormat(undefined, { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/** A person is in one place, whichever profile: the zone is kept on the person and read through any of their profiles. */
export function userTimezone(userId: string | null | undefined): string {
  if (userId) {
    const row = ensureDatabase().query("SELECT timezone FROM gond_user_prefs WHERE user_id = ?").get(personOf(userId)) as { timezone: string | null } | null;
    if (row?.timezone) return row.timezone;
  }
  return getSettings().timezone || "UTC";
}

export function setUserTimezone(profileId: string, timezone: unknown): boolean {
  const userId = personOf(profileId);
  const db = ensureDatabase();
  const current = db.query("SELECT timezone FROM gond_user_prefs WHERE user_id = ?").get(userId) as { timezone: string | null } | null;
  if (current?.timezone === timezone || !validTimezone(timezone)) return false;
  const at = now();
  db.query("INSERT INTO gond_user_prefs (user_id, timezone, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET timezone = excluded.timezone, updated_at = excluded.updated_at").run(userId, timezone, at);
  const profiles = profileIds(userId);
  const routines = db
    .query(`SELECT r.id, r.cron, r.enabled, b.user_id FROM gond_routines r JOIN gond_bots b ON b.id = r.bot_id WHERE b.user_id IN (${profiles.map(() => "?").join(", ")}) AND r.timezone != ?`)
    .all(...profiles, timezone) as { id: string; cron: string; enabled: number; user_id: string }[];
  for (const routine of routines) {
    let next: string | null = null;
    if (routine.enabled === 1) {
      try {
        next = nextRun(routine.cron, timezone)?.toISOString() ?? null;
      } catch {
        next = null;
      }
    }
    db.query("UPDATE gond_routines SET timezone = ?, next_run_at = ?, updated_at = ? WHERE id = ?").run(timezone, next, at, routine.id);
  }
  for (const owner of new Set(routines.map((routine) => routine.user_id))) settingsChanged(owner);
  return true;
}

export function userAccent(userId: string): Accent {
  const row = ensureDatabase().query("SELECT accent FROM gond_user_prefs WHERE user_id = ?").get(userId) as { accent: string | null } | null;
  return isAccent(row?.accent) ? row.accent : DEFAULT_ACCENT;
}

export function setUserAccent(userId: string, accent: Accent) {
  ensureDatabase()
    .query("INSERT INTO gond_user_prefs (user_id, accent, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET accent = excluded.accent, updated_at = excluded.updated_at")
    .run(userId, accent === DEFAULT_ACCENT ? null : accent, now());
  emit({ topic: "me", userId });
}

export function setUserThinkingAnimation(userId: string, animation: ThinkingAnimation) {
  ensureDatabase()
    .query("INSERT INTO gond_user_prefs (user_id, thinking_animation, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET thinking_animation = excluded.thinking_animation, updated_at = excluded.updated_at")
    .run(userId, animation === DEFAULT_THINKING_ANIMATION ? null : animation, now());
  emit({ topic: "me", userId });
}

export function userWeatherUnit(userId: string): WeatherPreference {
  const row = ensureDatabase().query("SELECT weather_unit FROM gond_user_prefs WHERE user_id = ?").get(userId) as { weather_unit: string } | null;
  return isWeatherPreference(row?.weather_unit) ? row.weather_unit : "auto";
}

export function setUserWeatherUnit(userId: string, unit: WeatherPreference) {
  ensureDatabase()
    .query("INSERT INTO gond_user_prefs (user_id, weather_unit, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET weather_unit = excluded.weather_unit, updated_at = excluded.updated_at")
    .run(userId, unit, now());
  emit({ topic: "me", userId });
}

type Talk = { style: ReplyStyle; emoji: EmojiLevel };

type TalkRow = { reply_style: string | null; emoji: string | null };

function talkOf(row: TalkRow | null): Talk {
  return { style: isReplyStyle(row?.reply_style) ? row.reply_style : "default", emoji: isEmojiLevel(row?.emoji) ? row.emoji : "default" };
}

export function profilePreferences(userId: string) {
  const row = ensureDatabase()
    .query("SELECT accent, thinking_animation, weather_unit, reply_style, emoji FROM gond_user_prefs WHERE user_id = ?")
    .get(userId) as (TalkRow & { accent: string | null; thinking_animation: string | null; weather_unit: string }) | null;
  return {
    accent: isAccent(row?.accent) ? row.accent : DEFAULT_ACCENT,
    thinkingAnimation: isThinkingAnimation(row?.thinking_animation) ? row.thinking_animation : DEFAULT_THINKING_ANIMATION,
    weatherUnit: isWeatherPreference(row?.weather_unit) ? row.weather_unit : "auto" as const,
    ...talkOf(row),
  };
}

export function userTalk(userId: string): Talk {
  const row = ensureDatabase().query("SELECT reply_style, emoji FROM gond_user_prefs WHERE user_id = ?").get(userId) as TalkRow | null;
  return talkOf(row);
}

export function setUserTalk(userId: string, talk: Talk) {
  ensureDatabase()
    .query("INSERT INTO gond_user_prefs (user_id, reply_style, emoji, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET reply_style = excluded.reply_style, emoji = excluded.emoji, updated_at = excluded.updated_at")
    .run(userId, talk.style === "default" ? null : talk.style, talk.emoji === "default" ? null : talk.emoji, now());
  emit({ topic: "me", userId });
}
