import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { takeLines } from "./gond-mcp.mjs";

export const IDLE_MS = Math.max(30_000, Number(process.env.BOT_IDLE_MS) || 10 * 60 * 1000);
export const MAX_AGENT_TURN_MS = 60 * 60 * 1000;

export const EXIT_GRACE_MS = 5_000;

export const MAX_STDERR = 4_000;

const MAX_LOG_BYTES = 5 * 1024 * 1024;
const MAX_QUEUED_EVENTS = 128;

export function systemReminder(text) {
  return `<system-reminder>\nThis part of your instructions changed since this session started. It replaces the earlier copy:\n\n${text}\n</system-reminder>\n\n`;
}

function sectionsOf(text) {
  const map = new Map();
  for (const part of text.split(/\n(?=## )/)) {
    const heading = part.split("\n", 1)[0];
    if (map.has(heading)) return null;
    map.set(heading, part);
  }
  return map;
}

// Past this share of the prompt, the whole of it is sent again: a handful of sections reads better than many.
const WHOLE_PROMPT_SHARE = 0.6;

/**
 * What a running session is told when its system prompt changed: only the sections that changed or went,
 * since every word sent stays in the session's history and is read again on every later turn; the whole
 * prompt when the sections can't be matched or most of it changed.
 */
export function promptChangeReminder(before, after) {
  if (before === after) return "";
  const was = before === null ? null : sectionsOf(before);
  const now = sectionsOf(after);
  if (!was || !now) return systemReminder(after);
  const changed = [...now].filter(([heading, part]) => was.get(heading) !== part).map(([, part]) => part);
  const gone = [...was.keys()].filter((heading) => !now.has(heading));
  const size = changed.reduce((sum, part) => sum + part.length, 0);
  if (!changed.length && !gone.length) return "";
  if (size > after.length * WHOLE_PROMPT_SHARE) return systemReminder(after);
  const dropped = gone.length ? `\n\nThese sections no longer apply: ${gone.map((heading) => heading.replace(/^#+\s*/, "")).join(", ")}.` : "";
  return `<system-reminder>\nThese sections of your instructions changed since this session started. Each replaces the section with the same heading; every other section stands as it was.\n\n${changed.join("\n\n")}${dropped}\n</system-reminder>\n\n`;
}

export function killTree(child, signal) {
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
    }
  }
}

export function createProtocolLogger(file, maxBytes = MAX_LOG_BYTES) {
  let queued = 0;
  let tail = Promise.resolve();
  let warned = false;
  const append = async (line) => {
    const stat = await fs.promises.stat(file).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (stat && stat.size + Buffer.byteLength(line) > maxBytes) await fs.promises.rename(file, `${file}.1`);
    const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW } = fs.constants;
    await fs.promises.appendFile(file, line, { flag: O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW, mode: 0o600 });
  };
  return (id, direction, type) => {
    if (queued >= MAX_QUEUED_EVENTS) return;
    if (typeof type !== "string" || type.length > 64) return;
    const line = JSON.stringify({ at: new Date().toISOString(), id, direction, type }) + "\n";
    if (Buffer.byteLength(line) > maxBytes) return;
    queued++;
    tail = tail.then(() => append(line)).catch((error) => {
      if (!warned) console.warn(`[box] couldn't write protocol trace: ${error.message}`);
      warned = true;
    }).finally(() => { queued--; });
    return tail;
  };
}

const MAX_RESULT_IMAGE_BYTES = 3 * 1024 * 1024;
const RESULT_IMAGE_TYPES = new Set(["image/png", "image/jpeg"]);
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

export function toolResultContent(value) {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return JSON.stringify(value ?? "");
  const fail = (message) => Object.assign(new Error(message), { status: 400 });
  if (!value.length) throw fail("A tool result needs at least one part");
  return value.map((part) => {
    if (!part || typeof part !== "object") throw fail("Each part must be an object");
    if (part.type === "text") {
      if (typeof part.text !== "string") throw fail("A text part needs text");
      return { type: "text", text: part.text };
    }
    if (part.type === "image") {
      if (typeof part.data !== "string" || !part.data || !BASE64.test(part.data)) throw fail("An image part needs base64 data");
      if (!RESULT_IMAGE_TYPES.has(part.mimeType)) throw fail("An image part must be image/png or image/jpeg");
      if (Math.floor((part.data.length * 3) / 4) > MAX_RESULT_IMAGE_BYTES) throw fail("An image part is larger than 3 MB");
      return { type: "image", data: part.data, mimeType: part.mimeType };
    }
    throw fail(`Unknown part type ${JSON.stringify(part.type)}`);
  });
}

export function permissionDecision(answer) {
  if (!answer || answer.isError) return { allow: false, message: typeof answer?.content === "string" ? answer.content : "No answer" };
  try {
    const parsed = JSON.parse(typeof answer.content === "string" ? answer.content : JSON.stringify(answer.content));
    return { allow: parsed?.behavior === "allow", message: typeof parsed?.message === "string" ? parsed.message : "" };
  } catch {
    return { allow: false, message: "Unreadable answer" };
  }
}

export class ReplyText {
  segments = [""];

  chunk(text) {
    this.segments[this.segments.length - 1] += text;
  }

  block(text) {
    if (!text.trim()) return;
    const last = this.segments.length - 1;
    this.segments[last] = this.segments[last].trim() ? `${this.segments[last].trimEnd()}\n\n${text.trim()}` : text;
  }

  tool() {
    if (this.segments[this.segments.length - 1].trim()) this.segments.push("");
  }

  current() {
    return this.segments[this.segments.length - 1];
  }

  text() {
    const after = this.current().trim();
    if (after) return after;
    return this.segments.map((s) => s.trim()).filter(Boolean).join("\n\n");
  }
}

export class BridgedSession {
  constructor(options) {
    this.id = options.id;
    this.cwd = options.cwd;
    this.baseEnv = options.env;
    this.uid = options.uid;
    this.gid = options.gid;
    this.socketDir = options.socketDir;
    this.mcpScript = options.mcpScript;
    this.log = options.log;
    this.onIdle = options.onIdle;
    this.onWarning = options.onWarning ?? (() => undefined);
    this.child = null;
    this.sessionId = null;
    this.argsKey = null;
    this.systemPromptHash = null;
    this.systemPromptText = null;
    this.turn = null;
    this.idleTimer = null;
    this.closing = null;
    this.bridge = null;
    this.tools = [];
    this.stderr = "";
    this.pendingCalls = new Map();
  }

  get running() {
    return Boolean(this.child && this.child.exitCode === null && !this.child.killed);
  }

  bridgeTools() {
    return this.tools;
  }

  async listen() {
    if (this.bridge) return this.bridge.path;
    fs.mkdirSync(this.socketDir, { recursive: true, mode: 0o755 });
    const socketPath = path.join(this.socketDir, `${this.id}.sock`);
    fs.rmSync(socketPath, { force: true });
    const clients = new Set();
    const server = net.createServer((socket) => {
      clients.add(socket);
      socket.once("close", () => clients.delete(socket));
      socket.setEncoding("utf8");
      const input = { pending: "" };
      socket.on("data", (chunk) => {
        for (const line of takeLines(input, chunk)) {
          if (line.trim()) void this.onBridgeMessage(socket, line);
        }
      });
      socket.on("error", () => undefined);
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => resolve());
    });
    if (this.uid !== undefined) fs.chownSync(socketPath, this.uid, this.gid);
    fs.chmodSync(socketPath, 0o600);
    this.bridge = { server, path: socketPath, clients };
    return socketPath;
  }

  async onBridgeMessage(socket, line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    this.log?.(this.id, "mcp", ["tools/list", "tools/call"].includes(message.method) ? message.method : "unknown");
    const answer = (result, error) => {
      if (!socket.destroyed) socket.write(`${JSON.stringify(error ? { id: message.id, error } : { id: message.id, result })}\n`);
    };
    if (message.method === "tools/list") {
      answer({ tools: this.bridgeTools() });
      return;
    }
    if (message.method === "tools/call") {
      const turn = this.turn;
      const { name, arguments: input, turnId } = message.params ?? {};
      if (!turn || turn.ending || (turnId && turnId !== turn.id)) {
        answer(null, "No turn in flight");
        return;
      }
      const result = await this.callTool(name, input ?? {});
      if (!result || turn.ending || this.turn !== turn) answer(null, "The turn ended");
      else answer(result);
      return;
    }
    answer(null, `Unknown method ${message.method}`);
  }

  callTool(name, input) {
    const callId = randomUUID();
    const { promise, resolve } = Promise.withResolvers();
    this.pendingCalls.set(callId, { name, promise, resolve });
    this.turn.onEvent({ type: "tool_call", callId, name, input });
    return promise;
  }

  answerTool(callId, { content, isError = false }) {
    const call = this.pendingCalls.get(callId);
    if (!call) return false;
    this.pendingCalls.delete(callId);
    call.resolve({ content, isError });
    return true;
  }

  async askPermission(tool, input) {
    if (!this.turn || this.turn.ending) return { allow: false, message: "No turn in flight" };
    const result = await this.callTool("permission", { tool_name: tool, input });
    return result ? permissionDecision(result) : { allow: false, message: "The turn ended" };
  }

  dropPendingCalls() {
    for (const call of this.pendingCalls.values()) call.resolve(null);
    this.pendingCalls.clear();
  }

  armIdle() {
    this.clearIdle();
    this.idleTimer = setTimeout(() => {
      if (!this.turn) void this.close().then(() => this.onIdle?.(this)).catch((error) => this.onWarning(error.message));
    }, IDLE_MS);
    this.idleTimer.unref?.();
  }

  clearIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  async close({ keepSession = true } = {}) {
    this.closing ??= this.shutdown().finally(() => { this.closing = null; });
    await this.closing;
    if (!keepSession) this.sessionId = null;
  }

  async closeBridge() {
    if (!this.bridge) return;
    const { server, path: socketPath, clients } = this.bridge;
    this.bridge = null;
    for (const socket of clients) socket.destroy();
    await new Promise((resolve) => server.close(() => resolve()));
    fs.rmSync(socketPath, { force: true });
  }

  async stopChild() {
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode) return;
    try {
      child.stdin.end();
    } catch {
    }
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        killTree(child, "SIGKILL");
        resolve();
      }, EXIT_GRACE_MS);
      child.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
      killTree(child, "SIGTERM");
    });
  }
}
