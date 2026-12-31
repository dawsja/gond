import { query } from "@anthropic-ai/claude-agent-sdk";
import { PassThrough } from "node:stream";
import { createHash, randomUUID } from "node:crypto";
import { BridgedSession, EXIT_GRACE_MS, MAX_STDERR, ReplyText, killTree, promptChangeReminder } from "./bridge.mjs";
import { CLAUDE_BIN, NOT_SIGNED_IN, queryClaude, sdkOptions } from "./claude.mjs";


export function parseVersion(text) {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(text ?? "");
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

const VERSION_TIMEOUT_MS = 15_000;

let versionLookup;

export function forgetClaudeVersion() {
  versionLookup = undefined;
}

export function claudeVersion({ bin = CLAUDE_BIN, env, uid, gid, timeoutMs = VERSION_TIMEOUT_MS } = {}) {
  versionLookup ??= queryClaude({ bin, args: ["--version"], env, uid, gid, timeoutMs }).then(
    ({ stdout, stderr }) => parseVersion(`${stdout}\n${stderr}`),
    () => null,
  );
  return versionLookup;
}

const CREDENTIAL_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
];

function stripCredentialEnv(env) {
  const clean = { ...env };
  for (const name of CREDENTIAL_ENV) delete clean[name];
  return clean;
}

export function parseAccess(value) {
  if (!value || value.kind !== "api") return { kind: "plan" };
  const baseUrl = typeof value.baseUrl === "string" ? value.baseUrl : "";
  const token = typeof value.token === "string" ? value.token : "";
  if (!/^https?:\/\/[^\s]+$/.test(baseUrl) || !/^[A-Za-z0-9_-]{16,200}$/.test(token)) return { kind: "plan" };
  const smallModel = typeof value.smallModel === "string" && /^[A-Za-z0-9._:/-]{1,120}(?:\[1m\])?$/.test(value.smallModel) ? value.smallModel : null;
  return { kind: "api", baseUrl, token, smallModel };
}

/**
 * Every bot session's Claude Code. Its own auto memory writes to ~/.claude/projects/<folder>/memory, which
 * Gond never loads, shows or moves to another engine: a bot told to remember something would say it
 * saved it and keep it only while it stays on Claude Code. Off, memory goes through memory_update.
 */
export const SESSION_ENV = { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" };

export function claudeAccessEnv(access) {
  if (access?.kind !== "api") return {};
  return {
    ANTHROPIC_BASE_URL: access.baseUrl,
    ANTHROPIC_AUTH_TOKEN: access.token,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",

    // Every tier and sub-agent, since a key that isn't Anthropic's knows none of Claude's names.
    ...(access.smallModel
      ? Object.fromEntries(["ANTHROPIC_DEFAULT_FABLE_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_SMALL_FAST_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL"].map((name) => [name, access.smallModel]))
      : {}),
  };
}

export const PERMISSION_MODES = ["ask", "full"];

export const SCREEN_SCRIPTING_DENIED = ["Bash(xdotool:*)", "Bash(ydotool:*)", "Bash(wtype:*)"];

export function sessionOptions({ model, maxTurns, systemPrompt, mcpServers, permission = "ask", sessionId, resume, askPermission }) {
  return {
    model, ...(maxTurns ? { maxTurns } : {}),
    systemPrompt: { type: "preset", preset: "claude_code", append: systemPrompt },
    mcpServers, disallowedTools: SCREEN_SCRIPTING_DENIED,
    settingSources: ["project"], includePartialMessages: true,
    extraArgs: { "replay-user-messages": null },
    ...(permission === "full"
      ? { permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true }
      : { permissionMode: "default", canUseTool: async (name, input) => {
          if (name.startsWith("mcp__gond__")) return { behavior: "allow", updatedInput: input };
          const answer = await askPermission(name, input);
          return answer.allow ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: answer.message || "Permission denied" };
        } }),
    ...(resume ? { resume: sessionId } : { sessionId }),
  };
}

export function argsKeyFor({ model, maxTurns, toolNames, permission, mcpServers = [], mcpRevs = [], access = { kind: "plan" }, timezone = null }) {
  const revs = mcpRevs.some(Boolean) ? { mcpRevs } : {};
  const zone = timezone ? { timezone } : {};
  return createHash("sha256").update(JSON.stringify({ model, maxTurns: maxTurns ?? null, toolNames, permission: permission ?? "ask", mcpServers, access, ...revs, ...zone })).digest("hex").slice(0, 16);
}

export function mcpServersConfig(servers) {
  const out = {};
  for (const server of Array.isArray(servers) ? servers : []) {
    if (!server || typeof server.name !== "string" || !/^[a-z0-9][a-z0-9_-]*$/i.test(server.name) || server.name === "gond") continue;
    if (server.type === "http" && typeof server.url === "string") {
      out[server.name] = { type: "http", url: server.url, headers: server.headers && typeof server.headers === "object" ? server.headers : {} };
    } else if (server.type === "stdio" && typeof server.command === "string" && server.command) {
      out[server.name] = { command: server.command, args: Array.isArray(server.args) ? server.args.map(String) : [], env: server.env && typeof server.env === "object" ? server.env : {} };
    }
  }
  return out;
}

export function settle(event) {
  if (!event || event.type !== "result") return null;
  if (event.origin?.kind === "task-notification") return null;
  const ok = event.is_error !== true && !event.subtype?.startsWith("error");
  const text = typeof event.result === "string" ? event.result : event.errors?.join(" ") ?? "";
  const stopReason = event.stop_reason ?? event.terminal_reason ?? null;
  if (ok) return { ok, text, stopReason };
  // A signed-out CLI says so only in the result's text ("Not logged in · Please run /login").
  return { ok, text, stopReason, ...(text.trim() ? { error: text.trim().slice(0, 500) } : {}), signedOut: NOT_SIGNED_IN.test(text) };
}

const TOKEN_FIELDS = { input: "inputTokens", output: "outputTokens", cacheRead: "cacheReadInputTokens", cacheWrite: "cacheCreationInputTokens" };

function tokensOf(entry) {
  return Object.fromEntries(Object.entries(TOKEN_FIELDS).map(([key, field]) => [key, Number.isFinite(entry?.[field]) ? Math.max(0, entry[field]) : 0]));
}

function perModel(map) {
  return map && typeof map === "object" ? Object.fromEntries(Object.entries(map).map(([model, entry]) => [model, tokensOf(entry)])) : null;
}

const spent = (tokens) => Object.values(tokens).some((n) => n > 0);

/**
 * The tokens a result's calls used, per model, and the running totals to compare the next result with.
 * `model_usage_since_last_result` says it outright; an older CLI only has `modelUsage`, a running total
 * per process, so the change since the last result is taken (a resumed process's first total holds the
 * turns before it, so it is only the baseline).
 */
export function usageSince(event, counted, resumed = false) {
  const totals = perModel(event?.modelUsage) ?? counted;
  let used = perModel(event?.model_usage_since_last_result);
  if (!used) {
    if (!totals) used = {};
    else if (!counted) used = resumed ? {} : totals;
    else {
      used = {};
      for (const [model, now] of Object.entries(totals)) {
        const before = counted[model];
        // A total that went down was reset (a /clear): what it holds now is all new.
        const reset = before && Object.keys(now).some((key) => now[key] < before[key]);
        used[model] = before && !reset ? Object.fromEntries(Object.keys(now).map((key) => [key, now[key] - before[key]])) : now;
      }
    }
  }
  return { used: Object.fromEntries(Object.entries(used).filter(([, tokens]) => spent(tokens))), counted: totals };
}

export function addUsage(a, b) {
  const out = { ...a };
  for (const [model, tokens] of Object.entries(b)) {
    const had = out[model];
    out[model] = had ? Object.fromEntries(Object.keys(tokens).map((key) => [key, (had[key] ?? 0) + tokens[key]])) : tokens;
  }
  return out;
}

const PLAN_WINDOWS = { five_hour: "session", seven_day: "weekly" };

/**
 * How much of a Claude plan's windows is used, from a `rate_limit_event` (the plan's own response headers;
 * absent on a key): the share used, 0 to 1, and when each window starts again.
 */
export function planLimits(event) {
  if (event?.type !== "rate_limit_event") return null;
  const info = event.rate_limit_info ?? {};
  const windows = { ...(info.unifiedWindows ?? {}) };
  if (!Object.keys(windows).length && PLAN_WINDOWS[info.rateLimitType]) windows[info.rateLimitType] = info;
  const out = {};
  for (const [key, name] of Object.entries(PLAN_WINDOWS)) {
    const window = windows[key];
    if (!Number.isFinite(window?.utilization) || !Number.isFinite(window?.resetsAt)) continue;
    out[name] = { used: Math.max(0, window.utilization), resetsAt: new Date(window.resetsAt * 1000).toISOString() };
  }
  return Object.keys(out).length ? out : null;
}

/**
 * A provider's refusal on an API key, which Claude Code would otherwise retry for minutes in silence:
 * a refused key or an unknown model or address won't heal by asking again.
 */
export function keyRefusal(event) {
  if (event?.type !== "system" || event.subtype !== "api_retry") return null;
  if (event.error_status === 401 || event.error_status === 403) return "The provider turned down your API key. Check the key and its address under Settings → AI.";
  if (event.error_status === 404) return "The provider doesn't know that model or address. Check both under Settings → AI.";
  return null;
}

/**
 * The model service a session's history was made on. A session never resumes on another: Claude can't
 * read another's thinking, and a model that doesn't know its context size would compact the lot first.
 */
export function backendOf(access) {
  if (access?.kind !== "api") return "plan";
  return `api:${createHash("sha256").update(`${access.baseUrl}\n${access.token}`).digest("hex").slice(0, 16)}`;
}

export function statusLine(event) {
  return event?.type === "system" && event.subtype === "status" && event.status === "compacting" ? "Summarizing the conversation so far" : null;
}

export function retryLine(event) {
  if (event?.type !== "system" || event.subtype !== "api_retry") return null;
  const count = Number.isFinite(event.attempt) && Number.isFinite(event.max_retries) ? ` (${event.attempt} of ${event.max_retries})` : "";
  const why = event.error_status === 429 ? "The model's API is busy or the plan's limit is reached" : "The model's API didn't answer";
  return `${why}, trying again${count}`;
}

/**
 * Handing work to a teammate ends nothing: a bot that answers and then tells another bot meant what
 * it wrote first for the person, so it stays part of the reply. Before any other tool it was narration.
 */
export function isHandoff(name) {
  return typeof name === "string" && /^(?:mcp__gond__)?(?:message_bot|delegate_bot)$/.test(name);
}

/**
 * The words of a reply as the model writes them, from the CLI's partial messages: a delta of text,
 * or the end of the text so far when a tool call starts (that text was narration, not the reply). A
 * handoff only starts a new paragraph.
 */
export function streamText(event) {
  if (event?.type === "content_block_delta" && event.delta?.type === "text_delta" && typeof event.delta.text === "string") return { type: "text_delta", text: event.delta.text };
  if (event?.type === "content_block_start" && /tool_use$/.test(event.content_block?.type ?? "")) return isHandoff(event.content_block?.name) ? { type: "text_delta", text: "\n\n" } : { type: "text_end" };
  return null;
}

export function readReply(reply, event) {
  const blocks = Array.isArray(event?.message?.content) ? event.message.content : [];
  for (const block of blocks) {
    if (block?.type === "text" && typeof block.text === "string") reply.block(block.text);
    else if (block?.type === "tool_use" && !isHandoff(block.name)) reply.tool();
  }
}

/** The CLI's echo of a message it read from stdin (with --replay-user-messages), not a tool result. */
export function isReplay(event) {
  if (event?.type !== "user" || event.isReplay !== true) return false;
  const content = event.message?.content;
  return !(Array.isArray(content) && content.some((block) => block?.type === "tool_result"));
}

export const STEER_FOLLOW_MS = 5_000;

function isResumeFailure({ resume, sawInit, stderr, exitCode }) {
  if (!resume || sawInit || exitCode === 0) return false;
  return /no conversation found|session.*(not found|does not exist|invalid)|could not resume|resume/i.test(stderr ?? "");
}

export function userMessage(prompt, images = []) {
  const blocks = images.flatMap((file) => {
    if (!file || typeof file.data !== "string" || typeof file.mediaType !== "string") return [];
    const source = { type: "base64", media_type: file.mediaType, data: file.data };
    if (file.mediaType === "application/pdf") {
      return [{ type: "document", source, ...(typeof file.name === "string" ? { title: file.name } : {}) }];
    }
    return file.mediaType.startsWith("image/") ? [{ type: "image", source }] : [];
  });
  if (!blocks.length) return { type: "user", message: { role: "user", content: prompt } };
  return { type: "user", message: { role: "user", content: [...blocks, { type: "text", text: prompt }] } };
}

export function loggable(message) {
  const content = message?.message?.content;
  if (!Array.isArray(content)) return message;
  return { ...message, message: { ...message.message, content: content.map(withoutData) } };
}

function withoutData(block) {
  if (!block || typeof block !== "object") return block;
  if (block.source?.data) return { ...block, source: { ...block.source, data: `[${block.source.data.length} base64 characters]` } };
  if (block.type === "tool_result" && Array.isArray(block.content)) return { ...block, content: block.content.map(withoutData) };
  return block;
}

export class AgentSession extends BridgedSession {
  constructor(options) {
    super(options);
    this.engine = "claude";
    this.env = stripCredentialEnv(options.env);
    this.launchEnv = this.env;
    this.bin = options.bin ?? CLAUDE_BIN;
    this.query = options.query ?? query;
    this.sawInit = false;
  }

  async ensure({ model, maxTurns, systemPrompt, tools, permission = "ask", mcpServers = [], access = { kind: "plan" }, timezone = null }) {
    if (this.closing) await this.closing;
    const toolNames = tools.map((tool) => tool.name).sort();
    const mcpRevs = (Array.isArray(mcpServers) ? mcpServers : []).map((server) => (typeof server?.rev === "string" ? server.rev : null));
    // A person who moved to another zone gets a relaunched (resumed) session, so its commands read their clock.
    const argsKey = argsKeyFor({ model, maxTurns, toolNames, permission, mcpServers: mcpServersConfig(mcpServers), mcpRevs, access, timezone });
    this.tools = tools.filter((tool) => tool.name !== "permission");
    const backend = backendOf(access);
    if (this.backend && this.backend !== backend) {
      if (this.running) await this.close({ keepSession: false });
      this.sessionId = null;
    }
    this.backend = backend;
    if (this.running && this.argsKey === argsKey) return { launched: false };
    if (this.running) await this.close({ keepSession: true });
    this.launchEnv = { ...this.env, ...(timezone ? { TZ: timezone } : {}), ...SESSION_ENV, ...claudeAccessEnv(access) };
    this.access = access;

    const socketPath = await this.listen();
    this.systemPromptHash = createHash("sha256").update(systemPrompt).digest("hex");
    this.systemPromptText = systemPrompt;
    const resume = Boolean(this.sessionId);
    const sessionId = this.sessionId ?? randomUUID();
    const servers = { gond: { command: process.execPath, args: [this.mcpScript, socketPath] }, ...mcpServersConfig(mcpServers) };
    this.stderr = "";
    this.sawInit = false;
    this.resume = resume;
    this.counted = null;
    this.input = new PassThrough({ objectMode: true });
    const stream = this.query({
      prompt: this.input,
      options: {
        ...sdkOptions({ bin: this.bin, cwd: this.cwd, env: this.launchEnv, uid: this.uid, gid: this.gid }, (child) => { this.child = child; }),
        ...sessionOptions({ model, maxTurns, systemPrompt, mcpServers: servers, permission, sessionId, resume, askPermission: this.askPermission.bind(this) }),
        stderr: (chunk) => { this.stderr = (this.stderr + chunk).slice(-MAX_STDERR); },
      },
    });
    this.stream = stream;
    this.replays = true;
    this.argsKey = argsKey;
    this.sessionId = sessionId;
    this.armIdle();
    void this.consume(stream);
    return { launched: true, resumed: resume };
  }

  async consume(stream) {
    let reason = "Claude Code exited";
    try {
      for await (const event of stream) {
        if (stream !== this.stream) return;
        this.onMessage(event);
      }
    } catch (error) {
      reason = error.message;
    } finally {
      if (this.stream === stream) {
        this.input.end();
        this.child = null;
        this.stream = null;
        const turn = this.turn;
        if (turn) {
          const detail = (this.stderr.trim() || reason).slice(0, 500);
          this.finishTurn(turn, {
            ok: false, text: "",
            stopReason: turn.refused ? "refused" : turn.interrupted ? "interrupted" : "exited",
            error: turn.refused ?? (turn.interrupted ? "The turn was interrupted" : detail),
            resumeFailed: isResumeFailure({ resume: this.resume, sawInit: this.sawInit, stderr: reason + this.stderr, exitCode: 1 }),
          });
        }
      }
    }
  }

  onMessage(event) {
    if (this.turn?.interrupted) return;
    if (event.type === "stream_event") {
      const text = this.turn && !event.parent_tool_use_id ? streamText(event.event) : null;
      if (text) this.turn.onEvent(text);
      return;
    }
    this.log("out", event.type === "user" ? loggable(event) : event);
    if (event.type === "system" && event.subtype === "init") {
      this.sawInit = true;

      if (this.turn?.held) {
        clearTimeout(this.turn.held.timer);
        this.turn.held = null;
      }

      if (typeof event.session_id === "string") this.sessionId = event.session_id;
      this.turn?.onEvent({ type: "init", sessionId: this.sessionId, permissionMode: event.permissionMode ?? null });
      return;
    }
    if (event.type === "result") this.countUsage(event);
    const limits = planLimits(event);
    if (limits) {
      this.turn?.onEvent({ type: "limits", limits });
      return;
    }
    if (!this.turn) return;

    // On the plan a 401 can be a sign-in being renewed, so only a key's refusal ends the turn here.
    const refused = this.access?.kind === "api" ? keyRefusal(event) : null;
    if (refused) {
      this.turn.refused = refused;
      this.kill();
      return;
    }
    const retry = retryLine(event);
    const busy = retry ?? statusLine(event);
    if (busy) {
      this.turn.onEvent({ type: "activity", line: busy, retrying: retry !== null });
      return;
    }
    if (event.parent_tool_use_id) return;
    if (isReplay(event)) {
      if (!this.turn.promptRead) this.turn.promptRead = true;
      else this.turn.unread = Math.max(0, this.turn.unread - 1);
      return;
    }
    const result = settle(event);
    if (result) {
      const turn = this.turn;
      if (!result.ok && isResumeFailure({ resume: this.resume, sawInit: this.sawInit, stderr: result.error, exitCode: 1 })) result.resumeFailed = true;
      // On a key a refusal is the key's (`keyRefusal`), never a sign-in on the computer.
      if (this.access?.kind === "api") delete result.signedOut;

      if (turn.unread > 0) {
        clearTimeout(turn.held?.timer);
        turn.held = { result, timer: setTimeout(() => this.finishTurn(turn, result), STEER_FOLLOW_MS) };
        return;
      }
      this.finishTurn(turn, result);
      return;
    }
    if (event.type === "assistant") readReply(this.turn.reply, event);
    this.turn.onEvent({ type: "line", line: JSON.stringify(event) });
  }

  turnWith({ prompt, images, timeoutMs, onEvent, systemPrompt, signal }) {
    if (this.turn) return Promise.reject(new Error("A turn is already in flight"));
    if (!this.running) return Promise.reject(new Error("No session"));
    if (signal?.aborted) {
      this.armIdle();
      return Promise.resolve({ ok: false, text: "", stopReason: "interrupted", error: "Aborted before the turn started" });
    }
    this.clearIdle();
    let text = prompt;
    const hash = createHash("sha256").update(systemPrompt).digest("hex");
    if (hash !== this.systemPromptHash) {
      text = promptChangeReminder(this.systemPromptText ?? null, systemPrompt) + prompt;
      this.systemPromptHash = hash;
      this.systemPromptText = systemPrompt;
    }
    return new Promise((resolve) => {
      const turn = {
        onEvent,
        interrupted: false,
        promptRead: false,

        unread: 0,
        held: null,
        reply: new ReplyText(),
        finish: (result) => {
          clearTimeout(timer);
          clearTimeout(turn.held?.timer);
          signal?.removeEventListener("abort", interrupt);
          this.dropPendingCalls();
          if (this.running) this.armIdle();
          resolve(result);
        },
      };
      const interrupt = () => {
        if (this.turn !== turn) return;
        turn.interrupted = true;
        clearTimeout(turn.held?.timer);
        this.kill();
      };
      const timer = setTimeout(interrupt, timeoutMs);
      signal?.addEventListener("abort", interrupt, { once: true });
      this.turn = turn;
      if (Object.keys(this.unreported ?? {}).length) {
        onEvent({ type: "usage", models: this.unreported });
        this.unreported = {};
      }
      const message = userMessage(text, images);
      this.log("in", loggable(message));
      this.input.write({ ...message, session_id: this.sessionId, parent_tool_use_id: null });
    });
  }

  /** What a result says was used goes to the turn running, or waits for the next one (a late subagent's result). */
  countUsage(event) {
    const { used, counted } = usageSince(event, this.counted, this.resume);
    this.counted = counted;
    this.unreported = addUsage(this.unreported ?? {}, used);
    if (this.turn && Object.keys(this.unreported).length) {
      this.turn.onEvent({ type: "usage", models: this.unreported });
      this.unreported = {};
    }
  }

  finishTurn(turn, result) {
    if (this.turn !== turn) return;
    this.turn = null;

    turn.finish({ ...result, text: turn.reply.text() || result.text });
  }

  async steer(text) {
    const turn = this.turn;
    if (!turn || turn.interrupted || !this.replays || !this.input?.writable) return false;
    turn.unread += 1;
    this.input.write({ ...userMessage(text), session_id: this.sessionId, parent_tool_use_id: null });
    return true;
  }

  kill() {
    const child = this.child;
    if (!child) return;
    killTree(child, "SIGTERM");
    setTimeout(() => killTree(child, "SIGKILL"), EXIT_GRACE_MS).unref?.();
  }

  async shutdown() {
    if (this.turn) this.finishTurn(this.turn, { ok: false, stopReason: "interrupted", error: "The session closed." });
    this.clearIdle();
    this.input?.end();
    this.stream?.close?.();
    this.stream = null;
    await this.stopChild();
    this.child = null;
    await this.closeBridge();
  }
}

const AUTH_TIMEOUT_MS = 10_000;

const authLookups = new Map();

/**
 * Whether the CLI is signed in, asked as the person. Anyone asking while a look runs for the same `key`
 * (the person) shares it, except `fresh`: a look started before a sign-in finished can't see it.
 */
export function authStatus({ bin = CLAUDE_BIN, env, uid, gid, key = null, fresh = false, timeoutMs = AUTH_TIMEOUT_MS } = {}) {
  const running = key === null ? undefined : authLookups.get(key);
  if (running && !fresh) return running;
  const lookup = readAuthStatus({ bin, env, uid, gid, timeoutMs });
  if (key !== null) {
    authLookups.set(key, lookup);
    void lookup.then(() => {
      if (authLookups.get(key) === lookup) authLookups.delete(key);
    });
  }
  return lookup;
}

async function readAuthStatus({ bin, env, uid, gid, timeoutMs }) {
  try {
    const { stdout } = await queryClaude({ bin, args: ["auth", "status", "--json"], env, uid, gid, timeoutMs });
    const text = stdout.trim();
    const start = text.indexOf("{");
    if (start === -1) return { known: false, loggedIn: null };
    const data = JSON.parse(text.slice(start));
    const loggedIn = data.loggedIn ?? data.logged_in ?? data.isLoggedIn ?? null;
    return {
      known: typeof loggedIn === "boolean",
      loggedIn: typeof loggedIn === "boolean" ? loggedIn : null,
      email: typeof data.email === "string" ? data.email : (data.account?.email ?? null),
      org: typeof data.orgName === "string" ? data.orgName : (data.organization?.name ?? data.org ?? null),
      method: typeof data.method === "string" ? data.method : (data.authMethod ?? null),
    };
  } catch {
    return { known: false, loggedIn: null };
  }
}
