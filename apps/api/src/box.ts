import type { BotFileEntry, DesktopControl, Engine, EngineSignIn, ModelChoice, ScreenStepType, ScreenTarget, TeachStep } from "@gond/shared";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { env } from "./config.ts";
import { userTimezone } from "./data/prefs.ts";
import { getUser, isAdmin } from "./data/users.ts";
import type { PictureEvent, ToolPart } from "./driver.ts";
import type { StepUpdate } from "./work.ts";

export type BoxConfig = { url: string; token: string; user: string | null };

type ExecResult = {
  exitCode: number;
  signal: string | null;
  output: string;
  truncated: boolean;
  timedOut: boolean;
};

function boxUrl(): string | null {
  const url = (env("BOX_URL") ?? "").trim().replace(/\/+$/, "");
  return url || null;
}

let tokenFile: { file: string; mtimeMs: number; token: string } | null = null;

function boxToken(fresh = false): string {
  const fromEnv = (env("BOX_TOKEN") ?? "").trim();
  if (fromEnv) return fromEnv;
  const file = path.join(env("BOX_STATE_DIR") || "/box-state", "token");
  try {
    const mtimeMs = statSync(file).mtimeMs;
    if (!fresh && tokenFile?.file === file && tokenFile.mtimeMs === mtimeMs) return tokenFile.token;
    const token = readFileSync(file, "utf8").trim();
    tokenFile = token ? { file, mtimeMs, token } : null;
    if (token) return token;
  } catch {
    tokenFile = null;
  }
  throw new Error(`No box token: set GOND_BOX_TOKEN on the API and the box, or mount the box's state volume at ${path.dirname(file)}.`);
}

function freshBoxToken(): string | null {
  try {
    return boxToken(true);
  } catch {
    return null;
  }
}

let saidNoToken = false;

/**
 * How to reach the box for one person, or null when this Gond has no computer. A box set up without a
 * token yet (it writes its own on first start, which may come after this API's) is reached with none
 * and answers as away until the token is there.
 */
export function boxConfig(userId: string | null = null): BoxConfig | null {
  const url = boxUrl();
  if (!url) return null;
  let token = "";
  try {
    token = boxToken();
  } catch (error) {
    if (!saidNoToken) console.warn(`[gond] ${error instanceof Error ? error.message : error}`);
    saidNoToken = true;
  }
  return { url, token, user: userId };
}

export class BoxError extends Error {
  readonly status: number;
  readonly code: string | null;
  constructor(message: string, status: number, code: string | null = null) {
    super(message);
    this.name = "BoxError";
    this.status = status;
    this.code = code;
  }
}

export function personHasControl(error: unknown): boolean {
  return error instanceof BoxError && error.status === 409 && error.code === "person_has_control";
}

/** Every request about a home names the person and their time zone, which the box runs everything of theirs on. */
function headersFor(config: BoxConfig, extra: Record<string, string> = {}): Record<string, string> {
  return { Authorization: `Bearer ${config.token}`, ...(config.user ? { "X-Gond-User": config.user, "X-Gond-Timezone": userTimezone(config.user) } : {}), ...extra };
}

async function request(config: BoxConfig, route: string, init: { method: string; headers?: Record<string, string>; body?: string | Uint8Array<ArrayBuffer>; signal?: AbortSignal }, retried = false): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(`${config.url}${route}`, { method: init.method, headers: headersFor(config, init.headers), body: init.body, redirect: "error", signal: init.signal });
  } catch (error) {
    const detail = error instanceof Error ? error.message : "unknown error";
    throw new BoxError(`The box at ${config.url} isn't reachable (${detail}). Is the box service running?`, 0);
  }
  if (res.status === 401) {
    // The box made a new token (its state volume was reset): only a token that changed is worth a retry.
    const token = freshBoxToken();
    if (token && token !== config.token) {
      await res.body?.cancel().catch(() => undefined);
      return request({ ...config, token }, route, init, retried);
    }
  }
  if (res.status === 404 && config.user && !retried) {
    const peek = (await res.clone().json().catch(() => ({}))) as { code?: string };
    if (peek.code === "no_account") {
      await res.body?.cancel().catch(() => undefined);
      await ensureBoxAccount(config);
      return request(config, route, init, true);
    }
  }
  return res;
}

async function call<T>(config: BoxConfig, method: string, route: string, body?: unknown, timeoutMs = 60_000, signal?: AbortSignal): Promise<T> {
  const res = await request(config, route, {
    method,
    headers: { "Content-Type": body instanceof ArrayBuffer ? "application/octet-stream" : "application/json" },
    body: body instanceof ArrayBuffer ? new Uint8Array(body) : body === undefined ? undefined : JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
  });
  const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string } & T;
  if (!res.ok) throw new BoxError(data.error ?? `Box request failed (${res.status})`, res.status, typeof data.code === "string" ? data.code : null);
  return data;
}

type BoxAccount = { id: string; name: string; uid: number | null; home: string };

const knownAccounts = new Map<string, BoxAccount>();

const creatingAccounts = new Map<string, { url: string; request: Promise<BoxAccount> }>();

async function ensureBoxAccount(config: BoxConfig): Promise<BoxAccount> {
  const id = config.user;
  if (!id) throw new BoxError("No person to make an account for", 400);
  const pending = creatingAccounts.get(id);
  if (pending?.url === config.url) return pending.request;
  const user = getUser(id);
  if (!user) throw new BoxError("No such person", 404);
  // A profile's account is named for the person and the profile, so its home reads as whose it is.
  const name = user.profile.isDefault ? user.name : `${user.name} ${user.profile.label}`;
  const request = call<{ ok: true; account: BoxAccount }>({ ...config, user: null }, "POST", "/accounts", { id: user.id, name, email: user.email, admin: isAdmin(user) }, 30_000).then(({ account }) => account);
  creatingAccounts.set(id, { url: config.url, request });
  try {
    const account = await request;
    if (creatingAccounts.get(id)?.request === request) knownAccounts.set(id, account);
    return account;
  } finally {
    if (creatingAccounts.get(id)?.request === request) creatingAccounts.delete(id);
  }
}

export function forgetBoxAccounts(): void {
  creatingAccounts.clear();
  knownAccounts.clear();
}

export function boxHome(userId: string): string | null {
  return knownAccounts.get(userId)?.home ?? null;
}

export async function removeBoxAccount(config: BoxConfig, userId: string): Promise<void> {
  await call({ ...config, user: null }, "DELETE", `/accounts/${userId}`, undefined, 120_000);
  creatingAccounts.delete(userId);
  knownAccounts.delete(userId);
}

type BoxSkillFile = { path: string; data: string; executable: boolean };

export function listBoxSkills(config: BoxConfig): Promise<{ skills: string[] }> {
  return call(config, "GET", "/skills", undefined, 10_000);
}

export function writeBoxSkill(config: BoxConfig, slug: string, files: BoxSkillFile[]): Promise<{ ok: true }> {
  return call(config, "PUT", `/skills/${slug}`, { files }, 120_000);
}

export async function deleteBoxSkill(config: BoxConfig, slug: string): Promise<void> {
  await call(config, "DELETE", `/skills/${slug}`);
}

const EXEC_TIMEOUT_MS = 10 * 60 * 1000;

export function health(config: BoxConfig): Promise<{ ok: boolean; agents: number; desktops?: number; updating?: boolean }> {
  return fetch(`${config.url}/health`, { signal: AbortSignal.timeout(5_000) }).then((r) => r.json() as Promise<{ ok: boolean; agents: number; updating?: boolean }>);
}

type BoxUpdateStatus = { running: boolean; startedAt?: string; finishedAt?: string | null; ok?: boolean | null; exitCode?: number | null; log?: string };

export function startBoxUpdate(config: BoxConfig): Promise<{ ok: true; startedAt: string }> {
  return call(config, "POST", "/update", {}, 120_000);
}

export function resetBox(config: BoxConfig): Promise<{ ok: true; removed: string[]; accounts: string[] }> {
  return call(config, "POST", "/reset", {}, 300_000);
}

/** The person's own account on the box as it was built, keeping their memories and sign-ins. */
export function resetBoxHome(config: BoxConfig): Promise<{ ok: true; removed: number }> {
  return call(config, "POST", "/home/reset", {}, 300_000);
}

export function boxUpdateStatus(config: BoxConfig): Promise<BoxUpdateStatus> {
  return call(config, "GET", "/update", undefined, 10_000);
}

export type BoxVersions = { node: string | null; bun: string | null; claude: string | null; codex?: string | null };

export function boxVersions(config: BoxConfig): Promise<BoxVersions> {
  return call(config, "GET", "/versions", undefined, 30_000);
}

/** What the computer holds, in bytes: its disk and memory, and per account what its bots run and use. */
export type BoxStats = {
  disk: { total: number; free: number };
  memory: { total: number; used: number };
  load: number[];
  cpus: number;
  people: { id: string; bots: number; screens: number; browsers: number; memory: number | null; disk: number | null }[];
  diskAt: string | null;
};

export function boxStats(config: BoxConfig): Promise<BoxStats> {
  return call({ ...config, user: null }, "GET", "/stats", undefined, 10_000);
}

/** `env` carries stored secrets for run_with_secrets: in the body only, never in the command line or a log. */
/** Runs a command as the person; aborting `signal` hangs up, which kills it on the box. */
export function execOnBox(config: BoxConfig, command: string, options: { cwd?: string | null; timeoutMs?: number; env?: Record<string, string>; signal?: AbortSignal } = {}): Promise<ExecResult> {
  const timeoutMs = options.timeoutMs ?? EXEC_TIMEOUT_MS;
  return call(config, "POST", "/exec", { command, cwd: options.cwd ?? null, timeoutMs, ...(options.env ? { env: options.env } : {}) }, timeoutMs + 30_000, options.signal);
}

export function readBoxFile(config: BoxConfig, filePath: string): Promise<{ content?: string; directory?: string[]; entries?: BotFileEntry[]; binary?: boolean; size?: number }> {
  return call(config, "GET", `/files?path=${encodeURIComponent(filePath)}`);
}

export async function readBoxFileBytes(config: BoxConfig, filePath: string, { signal, maxBytes = Infinity }: { signal?: AbortSignal; maxBytes?: number } = {}): Promise<Uint8Array> {
  const deadline = AbortSignal.timeout(120_000);
  const res = await request(config, `/files/raw?path=${encodeURIComponent(filePath)}`, { method: "GET", signal: signal ? AbortSignal.any([signal, deadline]) : deadline });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new BoxError(data.error ?? `Box request failed (${res.status})`, res.status);
  }
  const tooLarge = () => new BoxError(`Choose a file of ${maxBytes / 1024 / 1024} MB or less.`, 413);
  if (Number(res.headers.get("content-length")) > maxBytes) {
    await res.body?.cancel();
    throw tooLarge();
  }
  const bytes = await res.arrayBuffer();
  if (bytes.byteLength > maxBytes) throw tooLarge();
  return new Uint8Array(bytes);
}

export function writeBoxFile(config: BoxConfig, filePath: string, content: string): Promise<{ ok: true }> {
  return call(config, "PUT", "/files", { path: filePath, content });
}

/** Puts bytes at a path in the person's home, as them; up to 30 MB. */
export async function uploadBoxFile(config: BoxConfig, filePath: string, data: Uint8Array, signal?: AbortSignal): Promise<{ ok: true; size: number }> {
  const res = await request(config, `/files/raw?path=${encodeURIComponent(filePath)}`, { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: new Uint8Array(data), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000) });
  const body = (await res.json().catch(() => ({}))) as { error?: string; code?: string; size?: number };
  if (!res.ok) throw new BoxError(body.error ?? `Upload failed (${res.status})`, res.status, typeof body.code === "string" ? body.code : null);
  return { ok: true, size: body.size ?? data.byteLength };
}

/** A JPEG of a picture in the home, its long edge at most 1568 px, for a model to look at. */
export function previewBoxImage(config: BoxConfig, filePath: string, mediaType: string, signal?: AbortSignal): Promise<{ ok: true; mediaType: string; data: string; size: number }> {
  return call(config, "GET", `/files/preview?path=${encodeURIComponent(filePath)}&type=${encodeURIComponent(mediaType)}`, undefined, 60_000, signal);
}

export async function deleteBoxFile(config: BoxConfig, filePath: string, signal?: AbortSignal): Promise<void> {
  await call(config, "DELETE", `/files?path=${encodeURIComponent(filePath)}`, undefined, 60_000, signal);
}

type BoxFile = { content?: string; directory?: string[]; entries?: BotFileEntry[]; binary?: boolean; size?: number };

/**
 * A file or folder in the person's home as it is, without making their account on the computer: a
 * person who has none has no files, so both that and a missing file are null.
 */
export async function peekBoxFile(config: BoxConfig, filePath: string, signal: AbortSignal): Promise<BoxFile | null> {
  const res = await request(config, `/files?path=${encodeURIComponent(filePath)}`, { method: "GET", signal }, true);
  const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string } & BoxFile;
  if (res.status === 404) return null;
  if (!res.ok) throw new BoxError(data.error ?? `Box request failed (${res.status})`, res.status, typeof data.code === "string" ? data.code : null);
  return data;
}

/** A file's bytes as `peekBoxFile` reads a file: null when it, or the person's account, isn't there. */
export async function peekBoxFileBytes(config: BoxConfig, filePath: string, signal: AbortSignal): Promise<Uint8Array | null> {
  const res = await request(config, `/files/raw?path=${encodeURIComponent(filePath)}`, { method: "GET", signal }, true);
  if (res.status === 404) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new BoxError(data.error ?? `Box request failed (${res.status})`, res.status);
  }
  return new Uint8Array(await res.arrayBuffer());
}

export function ensureBotHome(config: BoxConfig, botId: string): Promise<{ ok: true; dir: string }> {
  return call(config, "POST", `/bots/${botId}`);
}

export async function deleteBotHome(config: BoxConfig, botId: string, keepFiles = false): Promise<void> {
  await call(config, "DELETE", `/bots/${botId}${keepFiles ? "/runtime" : ""}`, undefined, 120_000);
}

export async function openBoxStream(config: BoxConfig, route: string, signal?: AbortSignal, body?: unknown): Promise<Response> {
  const res = await request(config, route, {
    method: body === undefined ? "GET" : "POST",
    headers: { Accept: "text/event-stream", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new BoxError(data.error ?? `Box request failed (${res.status})`, res.status);
  }
  return res;
}

export type ClaudeCheck = { status: "ok" | "missing" | "unauthenticated" | "error"; detail: string };

export function checkClaude(config: BoxConfig): Promise<ClaudeCheck> {
  return call(config, "POST", "/claude/check", {}, 45_000);
}

type ClaudeAuth = { known: boolean; loggedIn: boolean | null; email?: string | null; org?: string | null; method?: string | null };

export function claudeAuth(config: BoxConfig): Promise<ClaudeAuth> {
  return call(config, "GET", "/claude/auth", undefined, 20_000);
}

export function signOutCodex(config: BoxConfig): Promise<{ ok: true }> {
  return call(config, "DELETE", "/codex/auth", undefined, 30_000);
}

export function codexAuth(config: BoxConfig): Promise<ClaudeCheck & { email?: string | null }> {
  return call(config, "GET", "/codex/auth", undefined, 25_000);
}

export function engineModels(config: BoxConfig, engine: Engine): Promise<{ models: ModelChoice[] }> {
  return call(config, "GET", `/engines/${engine}/models`, undefined, 45_000);
}

export function startEngineSignIn(config: BoxConfig, engine: Engine): Promise<{ signIn: EngineSignIn }> {
  return call(config, "POST", `/engines/${engine}/sign-in`, {}, 30_000);
}

export function engineSignIn(config: BoxConfig, engine: Engine): Promise<{ signIn: EngineSignIn | null }> {
  return call(config, "GET", `/engines/${engine}/sign-in`, undefined, 15_000);
}

export function engineSignInCode(config: BoxConfig, engine: Engine, code: string): Promise<{ signIn: EngineSignIn }> {
  return call(config, "POST", `/engines/${engine}/sign-in/code`, { code }, 15_000);
}

export async function cancelEngineSignIn(config: BoxConfig, engine: Engine): Promise<void> {
  await call(config, "DELETE", `/engines/${engine}/sign-in`, undefined, 15_000);
}

async function* readEvents<T>(body: ReadableStream<Uint8Array>): AsyncGenerator<T> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      let end = pending.indexOf("\n\n");
      while (end !== -1) {
        const frame = pending.slice(0, end);
        pending = pending.slice(end + 2);
        for (const line of frame.split("\n")) {
          if (line.startsWith("data:")) yield JSON.parse(line.slice(5).trim()) as T;
        }
        end = pending.indexOf("\n\n");
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export type AgentTool = { name: string; description: string; inputSchema: unknown; _meta?: { "anthropic/alwaysLoad": true } };

export type BoxAccess = { kind: "plan" } | { kind: "api"; baseUrl: string; token: string; smallModel?: string | null };

type AgentTurnInput = {
  bot: string;

  engine: Engine;
  access: BoxAccess;

  mcpServers?: unknown[];
  model: string;
  maxTurns?: number | null;
  permission: "ask" | "full";
  systemPrompt: string;
  prompt: string;
  followUp?: string;
  /** The CLI session to resume, as this API last heard it; without one the box resumes what it kept itself. */
  session?: string;
  attachments?: { name: string; mediaType: string; data: string }[];
  tools: AgentTool[];
  timeoutMs: number;
};

type AgentEvent =
  | { type: "init"; sessionId: string; permissionMode: string | null }
  | { type: "line"; line: string }
  | { type: "activity"; line: string; retrying?: boolean }
  | { type: "step"; step: StepUpdate }
  | { type: "tool_call"; callId: string; name: string; input: Record<string, unknown> }
  | { type: "text_delta"; text: string }
  | { type: "text_end"; text?: string }
  | ({ type: "picture" } & PictureEvent)
  /** Tokens per model since the last report, from Claude Code's results. */
  | { type: "usage"; models: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }> }
  /** A Claude plan's windows: the share used, 0 to 1, and when each starts again. */
  | { type: "limits"; limits: Record<string, { used: number; resetsAt: string }> }
  | AgentTurnResult
  | { type: "error"; missing: boolean; message: string };

type AgentTurnResult = {
  type: "result";
  ok: boolean;
  text: string;
  stopReason: string | null;
  error?: string;
  /** The CLI said it isn't signed in (on a plan, never a key's refusal). */
  signedOut?: boolean;
  sessionId: string | null;
  launched: boolean;
  resumed: boolean;
  recovered: boolean;
};

export async function runAgentTurn(
  config: BoxConfig,
  agentId: string,
  input: AgentTurnInput,
  options: { signal?: AbortSignal; onEvent: (event: AgentEvent) => void },
): Promise<AgentTurnResult | null> {
  const res = await openBoxStream(config, `/agents/${agentId}/turn`, options.signal, input);
  if (!res.body) throw new BoxError("The box sent no stream", 502);
  for await (const event of readEvents<AgentEvent>(res.body)) {
    options.onEvent(event);
    if (event.type === "result") return event;
    if (event.type === "error") throw new BoxError(event.message, event.missing ? 424 : 502);
  }
  return null;
}

export function answerAgentTool(config: BoxConfig, agentId: string, answer: { callId: string; content: string | ToolPart[]; isError?: boolean; needsAction?: boolean }, signal?: AbortSignal): Promise<{ ok: true }> {
  return call(config, "POST", `/agents/${agentId}/tool-result`, answer, 30_000, signal);
}

export function steerAgent(config: BoxConfig, agentId: string, text: string): Promise<{ steered: boolean }> {
  return call(config, "POST", `/agents/${agentId}/steer`, { text }, 15_000);
}

export function interruptAgent(config: BoxConfig, agentId: string): Promise<{ ok: true; interrupted: boolean }> {
  return call(config, "POST", `/agents/${agentId}/interrupt`, {});
}

export async function closeAgent(config: BoxConfig, agentId: string): Promise<void> {
  await call(config, "DELETE", `/agents/${agentId}`);
}

export function listAgents(config: BoxConfig): Promise<{ agents: { id: string; user: string | null; running: boolean; busy: boolean }[] }> {
  return call(config, "GET", "/agents", undefined, 10_000);
}

export type DesktopStatus = { bot: string; running: boolean; ready: boolean; width: number | null; height: number | null; viewers: number; control: DesktopControl };

const screenPath = (bot: string) => `/desktop/${encodeURIComponent(bot)}`;

export function desktopScreens(config: BoxConfig): Promise<{ screens: DesktopStatus[] }> {
  return call(config, "GET", "/desktop", undefined, 10_000);
}

/**
 * `primary` on the first start of the primary bot's screen hands it the browser profile from before each bot had its own;
 * `name` and `color` put the bot on its browser's homepage.
 */
type ScreenStart = { width: number; height: number; primary?: boolean; name?: string; color?: string; preview?: boolean };

export function startDesktop(config: BoxConfig, bot: string, body: ScreenStart): Promise<DesktopStatus> {
  return call(config, "POST", screenPath(bot), body, 45_000);
}

export async function stopDesktop(config: BoxConfig, bot?: string): Promise<void> {
  await call(config, "DELETE", bot ? screenPath(bot) : "/desktop");
}

export function connectDesktop(config: BoxConfig, bot: string, body: ScreenStart): Promise<{ id: string; width: number | null; height: number | null }> {
  return call(config, "POST", `${screenPath(bot)}/connections`, body, 45_000);
}

export function desktopInput(config: BoxConfig, bot: string, id: string, data: string | ArrayBuffer): Promise<{ ok: true }> {
  return call(config, "POST", `${screenPath(bot)}/connections/${id}/input`, typeof data === "string" ? { data } : data);
}

export async function disconnectDesktop(config: BoxConfig, bot: string, id: string): Promise<void> {
  await call(config, "DELETE", `${screenPath(bot)}/connections/${id}`);
}

export function desktopControl(config: BoxConfig, bot: string, body: { holder: "person" | "free"; from?: "bots" }, signal?: AbortSignal): Promise<DesktopStatus> {
  return call(config, "POST", `${screenPath(bot)}/control`, body, 10_000, signal);
}

/** A recording of the person showing a bot how, as the box has it (see the box's `recordings.mjs`). */
export type BoxRecording = {
  id: string;
  bot: string;
  startedAt: string;
  activeMs: number;
  maxMs: number;
  paused: boolean;
  pausedFor: "person" | "away" | null;
  ended: string | null;
  full: boolean;
  browser: boolean;
  steps: TeachStep[];
  frames: { n: number; step: number | null; width: number; height: number; bytes: number }[];
};

export type BoxRecordingEvent =
  | { type: "snapshot"; recording: BoxRecording }
  | { type: "step"; step: TeachStep; replaced: boolean }
  | { type: "frame"; frame: BoxRecording["frames"][number] }
  | { type: "status"; paused: boolean; pausedFor: "person" | "away" | null; ended: string | null; activeMs: number; full: boolean };

const recordingPath = (bot: string) => `${screenPath(bot)}/recording`;

export function startRecording(config: BoxConfig, bot: string, body: ScreenStart & { id: string; replace?: boolean }): Promise<BoxRecording> {
  return call(config, "POST", recordingPath(bot), body, 90_000);
}

export function recordingStatus(config: BoxConfig, bot: string, id: string): Promise<BoxRecording> {
  return call(config, "GET", `${recordingPath(bot)}?id=${encodeURIComponent(id)}`, undefined, 15_000);
}

export function changeRecording(config: BoxConfig, bot: string, id: string, action: "pause" | "resume" | "finish"): Promise<BoxRecording> {
  return call(config, "POST", `${recordingPath(bot)}/${action}?id=${encodeURIComponent(id)}`, undefined, 30_000);
}

export async function discardRecording(config: BoxConfig, bot: string, id: string): Promise<void> {
  await call(config, "DELETE", `${recordingPath(bot)}?id=${encodeURIComponent(id)}`, undefined, 15_000);
}

export async function recordingFrame(config: BoxConfig, bot: string, id: string, n: number): Promise<Uint8Array> {
  const res = await request(config, `${recordingPath(bot)}/frames/${n}?id=${encodeURIComponent(id)}`, { method: "GET", signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new BoxError(`The box has no picture ${n}`, res.status);
  return new Uint8Array(await res.arrayBuffer());
}

export async function* followRecording(config: BoxConfig, bot: string, id: string, signal: AbortSignal): AsyncGenerator<BoxRecordingEvent> {
  const res = await openBoxStream(config, `${recordingPath(bot)}/stream?id=${encodeURIComponent(id)}`, signal);
  if (!res.body) throw new BoxError("The box sent no stream", 502);
  yield* readEvents<BoxRecordingEvent>(res.body);
}

export function screenStreamPath(bot: string, id: string): string {
  return `${screenPath(bot)}/connections/${id}/stream`;
}

/** One step as the box takes it: coordinates in real screen (or page) pixels, a sign-in already filled in. */
export type ScreenStep = { type: ScreenStepType } & Record<string, unknown>;

export type ScreenView = "both" | "text" | "image";

export type ScreenBatch = {
  bot: string;
  primary?: boolean;
  name?: string;
  color?: string;
  target: ScreenTarget;
  steps: ScreenStep[];
  view?: ScreenView;
  zoom?: { x: number; y: number; width: number; height: number };
  saveTo?: string;
  /** The browser's list the model last saw, so this answer's says only what changed since. */
  since?: string;
  /** False leaves the refs' labels off the screenshot, for one the person will see. */
  marks?: boolean;
};

export type ScreenTab = { index: number; title: string; url: string; active: boolean };

export type ScreenResult = {
  ok: true;
  target: ScreenTarget;
  control: DesktopControl;
  screen: { width: number; height: number };
  image?: string;
  mime?: "image/png" | "image/jpeg";
  width?: number;
  height?: number;
  zoom?: { x: number; y: number; width: number; height: number };
  done: string[];
  error: { index: number; message: string } | null;
  outputs?: { index: number; text: string }[];
  url?: string;
  title?: string;
  tabs?: ScreenTab[];
  /** `changes` when `text` holds only what changed since the list `since` named: the refs gone, and how many are as they were. */
  elements?: { id?: string | null; text: string; note: string; changes?: { gone: string[]; same: number } } | null;
  dialog?: { type: string; message: string } | null;
  downloads?: string[];
};

// Twenty steps may each wait or load a page; the box bounds every one of them.
const SCREEN_BATCH_TIMEOUT_MS = 6 * 60_000;

export function screenBatch(config: BoxConfig, batch: ScreenBatch, signal?: AbortSignal): Promise<ScreenResult> {
  return call(config, "POST", "/computer", batch, SCREEN_BATCH_TIMEOUT_MS, signal);
}
