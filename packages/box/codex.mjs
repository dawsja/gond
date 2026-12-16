import path from "node:path";
import { BridgedSession, promptChangeReminder } from "./bridge.mjs";
import { argsKeyFor, mcpServersConfig } from "./agents.mjs";
import { CodexClient } from "./codex-client.mjs";

function inputs(prompt, images = []) {
  const pictures = images.filter((file) => /^image\/(jpeg|webp|png|gif)$/.test(file.mediaType));
  return [
    { type: "text", text: prompt, text_elements: [] },
    ...pictures.map(({ mediaType, data }) => ({ type: "image", url: `data:${mediaType};base64,${data}` })),
  ];
}

function codexServers(servers, script, socket) {
  const configured = { gond: { command: process.execPath, args: [script, socket], required: true, tool_timeout_sec: 600, default_tools_approval_mode: "approve" } };
  for (const [name, server] of Object.entries(mcpServersConfig(servers))) {
    configured[name] = server.type === "http" ? { url: server.url, http_headers: server.headers } : server;
  }
  return configured;
}

function toolStep(item) {
  switch (item.type) {
    case "commandExecution": return { tool: "Bash", input: { command: item.command } };
    case "fileChange": return { tool: "Edit", input: { file_path: item.changes?.[0]?.path } };
    case "mcpToolCall": return { tool: `mcp__${item.server}__${item.tool}`, input: item.arguments ?? {} };
    case "webSearch": return { tool: "WebSearch", input: { query: item.query } };
    case "imageView": return { tool: "Read", input: { file_path: item.path } };
    case "imageGeneration": return { tool: "create_image", title: "Making a picture" };
    case "collabAgentToolCall": return { tool: item.tool, title: "Working with a subagent" };
    default: return null;
  }
}

export function codexTokens(usage) {
  const count = (n) => Number.isFinite(n) ? Math.max(0, n) : 0;
  const cacheRead = count(usage.cachedInputTokens);
  const cacheWrite = count(usage.cacheWriteInputTokens);
  return { input: Math.max(0, count(usage.inputTokens) - cacheRead - cacheWrite), output: count(usage.outputTokens), cacheRead, cacheWrite };
}

function limitsFor(rateLimits) {
  const limits = {};
  for (const [key, name] of [["primary", "session"], ["secondary", "weekly"]]) {
    const window = rateLimits?.[key];
    if (Number.isFinite(window?.usedPercent) && Number.isFinite(window.resetsAt)) {
      limits[name] = { used: window.usedPercent / 100, resetsAt: new Date(window.resetsAt * 1000).toISOString() };
    }
  }
  return limits;
}

export class CodexSession extends BridgedSession {
  engine = "codex";
  backend = "plan";

  async ensure({ model, systemPrompt, tools, permission = "ask", mcpServers = [], timezone, maxTurns }) {
    const key = argsKeyFor({ model, permission, mcpServers, maxTurns, toolNames: tools.map((tool) => tool.name).sort(), timezone });
    this.tools = tools.filter((tool) => tool.name !== "permission");
    if (this.running && this.argsKey === key) return { launched: false };
    await this.close();
    const socket = await this.listen();
    const client = new CodexClient({
      cwd: this.cwd, uid: this.uid, gid: this.gid,
      env: { ...this.baseEnv, ...(timezone ? { TZ: timezone } : {}) },
      onRequest: (method, params) => this.approve(method, params),
      onEvent: (method, params) => { if (this.client === client) this.notify(method, params); },
      onExit: (error) => {
        if (this.client !== client) return;
        this.child = null;
        this.finish({ ok: false, error: error.message, stopReason: "exited" });
      },
    });
    this.client = client;
    this.child = client.child;
    try {
      await client.initialize();
      const { account } = await client.call("account/read", { refreshToken: false });
      if (account?.type !== "chatgpt") throw Object.assign(new Error("Sign in to Codex with ChatGPT under Settings → AI."), { signedOut: true });
      const limited = maxTurns === 1;
      const full = permission === "full" && !limited;
      const options = {
        cwd: this.cwd, model: model || null, developerInstructions: systemPrompt,
        sandbox: full ? "danger-full-access" : "read-only",
        approvalPolicy: full || limited ? "never" : "untrusted",
        config: {
          features: { image_generation: !limited, shell_tool: full },
          ...(limited ? { web_search: "disabled" } : {}),
          mcp_servers: limited ? {} : codexServers(mcpServers, this.mcpScript, socket),
        },
      };
      const previous = !limited && this.sessionId;
      let session;
      if (previous) {
        try {
          session = await client.call("thread/resume", { ...options, threadId: previous });
        } catch (error) {
          if (!/not found|no rollout|does not exist|invalid thread|unknown thread/i.test(error.message)) throw error;
        }
      }
      const resumed = Boolean(session);
      session ??= await client.call("thread/start", { ...options, ephemeral: limited });
      this.model = session.model;
      this.sessionId = session.thread.id;
      this.systemPromptText = systemPrompt;
      this.argsKey = key;
      this.limited = limited;
      this.armIdle();
      return { launched: true, resumed, recovered: Boolean(previous && !resumed) };
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async approve(method, params) {
    const turn = this.turn;
    const active = () => turn && turn === this.turn && !this.limited && params.threadId === this.sessionId && (!turn.id || turn.id === params.turnId);
    if (method === "item/permissions/requestApproval") return { permissions: {}, scope: "turn" };
    if (method === "item/tool/requestUserInput") return { answers: {} };
    if (method === "mcpServer/elicitation/request") {
      if (!active() || params.mode !== "form" || Object.keys(params.requestedSchema?.properties ?? {}).length) return { action: "decline" };
      const answer = await this.askPermission(`mcp__${params.serverName}__request`, { message: params.message });
      return active() && answer.allow ? { action: "accept", content: {} } : { action: "decline" };
    }
    if (method === "item/commandExecution/requestApproval") {
      if (!active() || !params.command || params.networkApprovalContext) return { decision: "decline" };
      const answer = await this.askPermission("Bash", { command: params.command, cwd: params.cwd });
      return { decision: active() && answer.allow ? "accept" : "decline" };
    }
    if (method === "item/fileChange/requestApproval") {
      const changes = turn?.files.get(params.itemId);
      if (!active() || !changes?.length) return { decision: "decline" };
      for (const change of changes) {
        if (!change.path || !active()) return { decision: "decline" };
        const answer = await this.askPermission("Edit", { file_path: change.path, diff: change.diff });
        if (!answer.allow) return { decision: "decline" };
      }
      return { decision: active() ? "accept" : "decline" };
    }
  }

  turnWith({ prompt, images, systemPrompt, onEvent, signal, timeoutMs }) {
    if (this.turn || !this.running) throw new Error("Codex isn't ready for a turn.");
    this.clearIdle();
    const text = promptChangeReminder(this.systemPromptText, systemPrompt) + prompt;
    this.systemPromptText = systemPrompt;
    const { promise, resolve } = Promise.withResolvers();
    const interrupt = () => this.kill();
    const turn = {
      resolve, onEvent, files: new Map(), images: new Set(), deliveries: [], signal, interrupt,
      timer: setTimeout(interrupt, timeoutMs), text: "", partial: "", total: null,
    };
    this.turn = turn;
    signal?.addEventListener("abort", interrupt, { once: true });
    onEvent({ type: "init", sessionId: this.sessionId, permissionMode: null });
    if (signal?.aborted) interrupt();
    else void this.client.call("turn/start", { threadId: this.sessionId, input: inputs(text, images) }).then(
      (result) => { turn.id = result.turn.id; },
      (error) => {
        if (this.turn !== turn) return;
        this.finish({ ok: false, stopReason: "error", error: error.message });
        void this.close();
      },
    );
    return promise;
  }

  async steer(text) {
    const turn = this.turn;
    if (!turn?.id || turn.ending) return false;
    try {
      const result = await this.client.call("turn/steer", { threadId: this.sessionId, expectedTurnId: turn.id, input: inputs(text) }, 10_000);
      return result.turnId === turn.id;
    } catch {
      return false;
    }
  }

  notify(method, params) {
    const turn = this.turn;
    if (!turn || (params.threadId && params.threadId !== this.sessionId)) return;
    if (method !== "turn/started" && params.turnId && params.turnId !== turn.id) return;
    const emit = turn.onEvent;
    switch (method) {
      case "turn/started":
        turn.id = params.turn.id;
        break;
      case "item/agentMessage/delta":
        turn.partial += params.delta;
        emit({ type: "text_delta", text: params.delta });
        break;
      case "item/started":
      case "item/completed": {
        const item = params.item;
        const done = method === "item/completed";
        if (item.type === "agentMessage" && done) {
          if (item.text && item.phase !== "commentary") turn.text = item.text;
          turn.partial = "";
          if (item.phase === "commentary" && item.text) emit({ type: "activity", line: item.text.slice(0, 200) });
        }
        if (item.type === "fileChange") turn.files.set(item.id, item.changes);
        const step = toolStep(item);
        if (!step) break;
        if (!done) emit({ type: "text_end" });
        const failed = item.error || item.failure || ["failed", "declined", "cancelled"].includes(item.status);
        emit({ type: "step", step: { id: item.id, ...step, status: done ? failed ? "failed" : "done" : "running", output: item.aggregatedOutput?.slice(0, 24000) } });
        if (item.type === "imageGeneration" && !this.limited) {
          if (!turn.images.has(item.id)) {
            turn.images.add(item.id);
            emit({ type: "picture", id: item.id, state: "making" });
          }
          if (done && !turn.imagesDone?.has(item.id)) {
            (turn.imagesDone ??= new Set()).add(item.id);
            turn.deliveries.push(this.deliver(turn, item, failed));
          }
        }
        break;
      }
      case "thread/tokenUsage/updated": {
        const usage = params.tokenUsage;
        if (!usage?.last || !turn.id || usage.total?.totalTokens === turn.total) break;
        turn.total = usage.total?.totalTokens;
        emit({ type: "usage", models: { [this.model]: codexTokens(usage.last) } });
        break;
      }
      case "account/rateLimits/updated":
        emit({ type: "limits", limits: limitsFor(params.rateLimits) });
        break;
      case "error":
        if (params.willRetry) emit({ type: "activity", line: "Codex is trying again" });
        else turn.error = params.error?.message;
        break;
      case "turn/completed":
        if (turn.id && turn.id !== params.turn.id) break;
        turn.ending = true;
        void Promise.all(turn.deliveries).then(() => {
          if (turn !== this.turn) return;
          const error = params.turn.error?.message ?? turn.error ?? turn.imageError;
          this.finish({ ok: params.turn.status === "completed" && !error, stopReason: params.turn.status, error, signedOut: /unauthorized|sign in again|refresh token/i.test(error ?? "") });
        });
        break;
    }
  }

  async deliver(turn, item, failed) {
    try {
      if (failed) throw new Error("Codex couldn't generate this picture.");
      let data = item.result;
      if (!data && item.savedPath) {
        const file = path.resolve(item.savedPath);
        const roots = [this.baseEnv.CODEX_HOME, this.cwd].filter(Boolean);
        if (roots.some((root) => file.startsWith(path.resolve(root, "generated_images") + path.sep))) {
          data = (await this.client.call("fs/readFile", { path: file })).dataBase64;
        }
      }
      if (!data || typeof data !== "string" || data.length > 40 * 1024 * 1024) throw new Error("No usable image.");
      if (turn !== this.turn) return;
      turn.onEvent({ type: "picture", id: item.id, state: "done", data: data.replace(/^data:image\/\w+;base64,/, "") });
    } catch {
      turn.imageError = "Codex couldn't deliver the picture. Try again or check image generation access on your plan.";
      if (turn === this.turn) turn.onEvent({ type: "picture", id: item.id, state: "failed" });
    }
  }

  finish(result) {
    const turn = this.turn;
    if (!turn) return;
    this.turn = null;
    clearTimeout(turn.timer);
    turn.signal?.removeEventListener("abort", turn.interrupt);
    for (const id of turn.images) {
      if (!turn.imagesDone?.has(id)) turn.onEvent({ type: "picture", id, state: "failed" });
    }
    this.dropPendingCalls();
    if (this.running) this.armIdle();
    turn.resolve({ text: turn.partial || turn.text, ...result });
  }

  kill() {
    const turn = this.turn;
    if (!turn) return;
    if (turn.id) void this.client.call("turn/interrupt", { threadId: this.sessionId, turnId: turn.id }).catch(() => undefined);
    this.finish({ ok: false, error: "The turn was interrupted", stopReason: "interrupted" });
    this.client.close();
    this.clearIdle();
  }

  async close({ keepSession = true } = {}) {
    this.client?.close();
    this.child = null;
    this.clearIdle();
    if (!keepSession) this.sessionId = null;
    await this.closeBridge();
  }
}
