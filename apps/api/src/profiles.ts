import { ACCENTS, DEFAULT_ACCENT, isAccent, isProfileIcon, MAX_PROFILES, profileLabelError, type Profile } from "@gond/shared";
import { boxConfig, removeBoxAccount } from "./box.ts";
import { disconnect, forgetComposioCache } from "./composio.ts";
import { ensureDatabase } from "./db/init.ts";
import { setUserAccent, userAccent } from "./data/prefs.ts";
import { insertProfile, profileOf, profilesOf, removeProfileRows, updateProfile, type ProfileRow } from "./data/profiles.ts";
import { listConnections } from "./data/settings.ts";
import { UNREAD_LINES } from "./data/threads.ts";
import { avatarUrlAt, deleteUserData } from "./data/users.ts";
import { emit } from "./events.ts";
import { signOutGrok } from "./grok.ts";
import { stopAll } from "./responder.ts";

const ICON_ERROR = "Pick one of the icons on offer";

const unreadForProfile = `SELECT COUNT(*) FROM gond_threads t WHERE t.user_id = p.value
  AND NOT EXISTS (SELECT 1 FROM gond_bots b WHERE b.thread_id = t.id AND b.hidden = 1)
  AND EXISTS (SELECT 1 FROM gond_messages m WHERE m.thread_id = t.id AND ${UNREAD_LINES} AND m.from_thread_id IS NULL AND m.created_at > COALESCE(t.last_read_at, ''))`;

export const PROFILE_STATUS = `SELECT p.value AS id, prefs.accent, COALESCE(own.updated_at, fallback.updated_at) AS avatar,
    (${unreadForProfile}) AS unread,
    (SELECT COUNT(*) FROM gond_approvals a JOIN gond_bots b ON b.id = a.bot_id WHERE b.user_id = p.value AND a.status = 'pending') AS needsYou
    FROM json_each(?) p
    LEFT JOIN gond_user_prefs prefs ON prefs.user_id = p.value
    LEFT JOIN gond_user_avatars own ON own.user_id = p.value
    LEFT JOIN gond_user_avatars fallback ON fallback.user_id = ?`;

function withStatus(personId: string, rows: ProfileRow[]): Profile[] {
  const status = ensureDatabase().query(PROFILE_STATUS)
    .all(JSON.stringify(rows.map((row) => row.id)), personId) as { id: string; accent: string | null; avatar: string | null; unread: number; needsYou: number }[];
  const byId = new Map(status.map((item) => [item.id, item]));
  return rows.map(({ id, label, isDefault, icon, muted }) => {
    const { accent, avatar, unread, needsYou } = byId.get(id)!;
    return { id, label, isDefault, icon, muted, accent: isAccent(accent) ? accent : DEFAULT_ACCENT, avatar: avatarUrlAt(avatar), unread, needsYou };
  });
}

export function listProfiles(personId: string): Profile[] {
  return withStatus(personId, profilesOf(personId));
}

export function createProfile(personId: string, label: string, icon: string | null = null): Profile | { error: string } {
  const profiles = profilesOf(personId);
  if (profiles.length >= MAX_PROFILES) return { error: `You can have up to ${MAX_PROFILES} profiles. Delete one to make another.` };
  const problem = profileLabelError(label, profiles.map((p) => p.label)) ?? (icon === null || isProfileIcon(icon) ? null : ICON_ERROR);
  if (problem) return { error: problem };
  const worn = new Set(profiles.map((p) => userAccent(p.id)));
  const row = insertProfile(personId, label.trim(), icon);
  const accent = ACCENTS.find((a) => !worn.has(a));
  if (accent) setUserAccent(row.id, accent);
  emit({ topic: "profiles", userId: personId });
  return withStatus(personId, [row])[0]!;
}

export function editProfile(id: string, change: { label?: string; icon?: string | null }): Profile | { error: string } {
  const profile = profileOf(id);
  if (!profile) return { error: "Couldn't find that profile" };
  if (change.label !== undefined) {
    const others = profilesOf(profile.personId).filter((p) => p.id !== id).map((p) => p.label);
    const problem = profileLabelError(change.label, others);
    if (problem) return { error: problem };
  }
  if (typeof change.icon === "string" && !isProfileIcon(change.icon)) return { error: ICON_ERROR };
  updateProfile(id, { label: change.label?.trim(), icon: change.icon });
  emit({ topic: "profiles", userId: profile.personId });
  emit({ topic: "me", userId: id });
  return withStatus(profile.personId, [profileOf(id)!])[0]!;
}

export async function deleteProfile(id: string): Promise<void> {
  const profile = profileOf(id);
  if (!profile || profile.isDefault) return;
  await wipe(id);
  removeProfileRows(id);
  emit({ topic: "profiles", userId: profile.personId });
}

/** A person and every profile of theirs, as deleting a profile is; their sign-ins and account are the caller's to remove. */
export async function removePerson(personId: string): Promise<void> {
  await deleteProfilesOf(personId);
  await wipe(personId);
}

async function wipe(id: string): Promise<void> {
  await stopAll(id).catch(() => undefined);
  await signOutGrok(id).catch(() => false);
  for (const connection of listConnections(id)) await disconnect(id, connection.toolkit).catch(() => false);
  forgetComposioCache(id);
  deleteUserData(id);
  const box = boxConfig();
  if (box) await removeBoxAccount(box, id).catch((error: unknown) => console.warn(`[gond] could not remove ${id}'s account on the box: ${error instanceof Error ? error.message : error}`));
}

async function deleteProfilesOf(personId: string): Promise<void> {
  for (const profile of profilesOf(personId)) if (!profile.isDefault) await deleteProfile(profile.id);
}
