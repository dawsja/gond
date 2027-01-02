import type { Bot, McpServer } from "@gond/shared";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { appUrl } from "./config.ts";
import { getBot, getBotAvatar, listBots } from "./data/bots.ts";
import { cancelFokusWakes, receiveWakes, wakeReceipts, wakeSchema } from "./data/fokus-wakes.ts";
import { ensureDatabase } from "./db/init.ts";
import { subscribe } from "./events.ts";
import { now, randomString } from "./ids.ts";
import { decryptSecret, encryptSecret } from "./secrets.ts";

type Link = { user_id: string; origin: string; client_id: string; oauth: string | null; synced_at: string | null; error: string | null; subscription: string | null };
type Login = { user: string; origin: string; client: string; verifier: string; expires: number; redirect: string };
type Keys = { accessToken: string; refreshToken: string; expires: number };
type Entry = { user: string; bot: string; server: McpServer; proxy: string; token: string; expires: number };
const pending = new Map<string, Login>();
const entries = new Map<string, Entry>();
const fingerprints = new Map<string, string>();
const jobs = new Map<string, Promise<unknown>>();
const scope = "fokus.gond offline_access";


function serial<T>(user: string, run: () => Promise<T>): Promise<T> {
  const next = (jobs.get(user) ?? Promise.resolve()).then(run, run);
  jobs.set(user, next);
  const done = () => { if (jobs.get(user) === next) jobs.delete(user); };
  void next.then(done, done);
  return next;
}

function link(user: string) {
  return ensureDatabase().query("SELECT * FROM gond_fokus WHERE user_id=?").get(user) as Link | null;
}

export function fokusStatus(user: string) {
  const row = link(user);
  return { connected: !!row?.oauth, wakes: !!row?.subscription, url: row?.origin ?? "", syncedAt: row?.synced_at ?? null, error: row?.error ?? null,
    approved: [...entries.values()].filter((v) => v.user === user && v.expires > Date.now()).length };
}

export function fokusEntry(id: string) {
  const entry = entries.get(id);
  if (!entry || entry.expires <= Date.now()) return null;
  const bot = getBot(entry.bot);
  return bot && bot.userId === entry.user && !bot.hidden && link(entry.user)?.oauth ? entry : null;
}

export function sharedFokus(server: McpServer, user: string) {
  const row = link(user);
  if (!row?.oauth) return false;
  if (server.name.toLowerCase() === "fokus") return true;
  return !!server.url && URL.canParse(server.url) && new URL(server.url).origin === row.origin;
}

export function fokusSecrets(user?: string) {
  return [...entries.values()].filter((entry) => !user || entry.user === user).flatMap((entry) => [entry.token, entry.proxy]);
}

export function fokusServer(bot: Pick<Bot, "userId"> & Partial<Pick<Bot,"id">>) {
  const entry = bot.id ? fokusEntry("fokus-" + bot.id) : null;
  return entry && entry.user === bot.userId ? entry.server : null;
}

function forget(user: string) {
  for (const [id, entry] of entries) if (entry.user === user) entries.delete(id);
  fingerprints.delete(user);
}

function originOf(value: string) {
  const url = new URL(value);
  const local = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((!local && url.protocol !== "https:") || url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw Error("Invalid Fokus address");
  return url.origin;
}

async function send(url: string, body: BodyInit, access?: string) {
  const headers = new Headers();
  if (access) headers.set("Authorization", "Bearer " + access);
  if (typeof body === "string") headers.set("Content-Type", "application/json");
  const res = await fetch(url, { method: "POST", body, headers, redirect: "error", signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw Error("Fokus returned " + res.status);
  return res.json();
}

export async function startFokus(user: string, value: string) {
  const origin = originOf(value);
  const redirect = originOf(appUrl()) + "/api/fokus/callback";
  const row = link(user);
  if (row?.oauth && row.origin !== origin) throw Error("Already linked");
  const client = row?.origin === origin ? row.client_id : z.object({ client_id: z.string().min(1) }).parse(await send(origin + "/api/auth/oauth2/register", JSON.stringify({
    client_name: "Gond", redirect_uris: [redirect], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
    token_endpoint_auth_method: "none", scope,
  }))).client_id;
  const verifier = randomString(48);
  const state = randomString(32);
  for (const [key, old] of pending) if (old.user === user || old.expires < Date.now()) pending.delete(key);
  pending.set(state, { user, origin, client, redirect, verifier, expires: Date.now() + 600000 });
  const params = new URLSearchParams({ response_type: "code", client_id: client, redirect_uri: redirect, state, scope,
    resource: origin + "/mcp", prompt: "consent", code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url") });
  return origin + "/api/auth/oauth2/authorize?" + params;
}

async function tokens(origin: string, client: string, fields: Record<string, string>): Promise<Keys> {
  const body = new URLSearchParams({ ...fields, client_id: client, resource: origin + "/mcp" });
  const res = z.object({ access_token: z.string().min(1), refresh_token: z.string().min(1), expires_in: z.number() })
    .parse(await send(origin + "/api/auth/oauth2/token", body));
  return { accessToken: res.access_token, refreshToken: res.refresh_token, expires: Date.now() + res.expires_in * 1000 };
}

export async function finishFokus(user: string, state: string, code: string) {
  const login = pending.get(state);
  if (!login || login.user !== user || login.expires <= Date.now()) throw Error("Invalid sign-in");
  pending.delete(state);
  return serial(user, async () => {
    const { origin, client, redirect, verifier } = login;
    const keys = await tokens(origin, client, { grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier });
    forget(user);
    cancelFokusWakes(user);
    ensureDatabase().query("INSERT OR REPLACE INTO gond_fokus(user_id,origin,client_id,oauth) VALUES(?,?,?,?)")
      .run(user, origin, client, encryptSecret(JSON.stringify(keys)));
    ensureDatabase().query("UPDATE gond_mcp_servers SET enabled=0 WHERE user_id=? AND url IN (?,?)").run(user, origin + "/mcp", origin + "/mcp/");
    await update(user);
  });
}

async function access(row: Link) {
  if (!row.oauth) throw Error("Disconnected");
  const keys = JSON.parse(decryptSecret(row.oauth)) as Keys;
  if (keys.expires > Date.now() + 60000) return keys.accessToken;
  const fresh = await tokens(row.origin, row.client_id, { grant_type: "refresh_token", refresh_token: keys.refreshToken });
  ensureDatabase().query("UPDATE gond_fokus SET oauth=? WHERE user_id=? AND oauth=?")
    .run(encryptSecret(JSON.stringify(fresh)), row.user_id, row.oauth);
  return fresh.accessToken;
}

const response = z.object({
  wakes: z.array(wakeSchema).max(500).optional(),
  credentials: z.array(z.object({ id: z.string(), token: z.string().regex(/^gond_[\w-]{43}$/), grantId: z.uuid(), role: z.enum(["Agent","Reviewer"]), create: z.boolean().optional() })),
  needAvatars: z.array(z.string()),
});
function roster(user: string) {
  return listBots({ userId: user }).map(({ id, name, title, shape, color, avatar }) => ({
    id, name, title, shape, color, avatarVersion: avatar ? new URL(avatar, "http://localhost").searchParams.get("v") : null,
  }));
}

async function update(user: string, changedOnly = false) {
  const row = link(user);
  if (!row?.oauth) return;
  const bots = roster(user);
  const receipts = row.subscription ? wakeReceipts(user) : [];
  const body = JSON.stringify({ bots, subscription: row.subscription ?? undefined, receipts, managerWakes: true });
  if (changedOnly && fingerprints.get(user) === body) return;
  try {
    const auth = await access(row);
    const base = row.origin + "/api/gond";
    const expires = Date.now() + 175000;
    const data = response.parse(await send(base + "/sync", body, auth));
    const next: Entry[] = [];
    for (const key of data.credentials) {
      if (!bots.some((b) => b.id === key.id)) continue;
      const id = "fokus-" + key.id;
      const prior = entries.get(id);
      const rev = key.grantId + ":" + key.role + (key.create ? ":create" : "");
      const proxy = prior?.server.refreshedAt === rev ? prior.proxy : randomString(32);
      const server: McpServer = { id, name: "fokus", transport: "http", url: row.origin + "/mcp", headers: {}, args: [], env: {},
        enabled: true, authStatus: "signed_in", authError: null, oauthRedirect: "app", createdAt: now(), updatedAt: now(), refreshedAt: rev };
      next.push({ bot: key.id, user, proxy, token: key.token, expires, server });
    }
    forget(user);
    for (const entry of next) entries.set(entry.server.id, entry);
    if (row.subscription && data.wakes) {
      receiveWakes(user, row.subscription, receipts, data.wakes, data.credentials.filter((key) => next.some((entry) => entry.bot === key.id)));
    }
    for (const bot of bots) {
      if (!bot.avatarVersion || !data.needAvatars.includes(bot.id) || getBot(bot.id)?.userId !== user) continue;
      const image = getBotAvatar(bot.id);
      if (image) await send(base + "/avatar/" + encodeURIComponent(bot.id) + "?v=" + encodeURIComponent(bot.avatarVersion), new Uint8Array(image.data), auth);
    }
    fingerprints.set(user, body);
    const warning = row.subscription && !data.wakes ? "Update Fokus to let tickets wake your bots." : null;
    ensureDatabase().query("UPDATE gond_fokus SET synced_at=?, error=? WHERE user_id=?").run(now(), warning, user);
  } catch {
    forget(user);
    ensureDatabase().query("UPDATE gond_fokus SET error=? WHERE user_id=?").run("Sync failed. Check Fokus and reconnect if access was revoked.", user);
  }
}

export function syncFokus(user: string, changedOnly = false) {
  return serial(user, () => update(user, changedOnly));
}

export function setFokusWakes(user: string, enabled: boolean, origin: string) {
  return serial(user, async () => {
    const row = link(user);
    if (!row?.oauth || row.origin !== origin) return false;
    if (enabled !== !!row.subscription) {
      if (!enabled) cancelFokusWakes(user);
      ensureDatabase().query("UPDATE gond_fokus SET subscription=? WHERE user_id=?").run(enabled ? randomUUID() : null, user);
    }
    await update(user);
    return true;
  });
}

export function disconnectFokus(user: string) {
  return serial(user, async () => {
    const row = link(user);
    cancelFokusWakes(user);
    let confirmed = false;
    if (row?.oauth) {
      try {
        await send(row.origin + "/api/gond/disconnect", "{}", await access(row));
        confirmed = true;
      } catch {
        confirmed = false;
      }
    }
    for (const [key, login] of pending) if (login.user === user) pending.delete(key);
    forget(user);
    ensureDatabase().query("UPDATE gond_fokus SET oauth=NULL,error=NULL,synced_at=NULL,subscription=NULL WHERE user_id=?").run(user);
    return confirmed;
  });
}

export function watchFokus() {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  function reconcile() {
    const rows = ensureDatabase().query("SELECT user_id FROM gond_fokus WHERE oauth IS NOT NULL").all() as { user_id: string }[];
    for (const row of rows) void syncFokus(row.user_id);
    for (const user of fingerprints.keys()) if (!rows.some((r) => r.user_id === user)) forget(user);
  }
  const unsubscribe = subscribe((event) => {
    if (event.topic !== "bots" || !event.userId) return;
    const user = event.userId;
    if (timers.has(user)) return;
    timers.set(user, setTimeout(() => {
      timers.delete(user);
      void syncFokus(user, true);
    }, 300));
  });
  reconcile();
  const interval = setInterval(reconcile, 30000);
  return () => {
    unsubscribe();
    clearInterval(interval);
    for (const timer of timers.values()) clearTimeout(timer);
  };
}
