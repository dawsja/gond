import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { killTree } from "./bridge.mjs";
import { takeLines } from "./gond-mcp.mjs";

export const CODEX_CLI = createRequire(import.meta.url).resolve("@openai/codex/bin/codex.js");
const MAX_FRAME = 48 * 1024 * 1024;

export class CodexClient {
  nextId = 1;
  waiting = new Map();

  constructor({ cwd, env, uid, gid, onEvent, onRequest, onExit }) {
    this.onEvent = onEvent;
    this.onRequest = onRequest;
    this.onExit = onExit;
    const child = spawn(process.execPath, [CODEX_CLI, "app-server"], {
      cwd, env, detached: true, windowsHide: true,
      ...(uid === undefined ? {} : { uid, gid }),
      stdio: ["pipe", "pipe", "ignore"],
    });
    this.child = child;
    this.exited = new Promise((resolve) => child.once("close", resolve));
    child.once("error", (error) => this.close(error));
    child.once("close", () => this.close(new Error("Codex stopped unexpectedly.")));
    child.stdin.on("error", (error) => this.close(error));
    const input = { pending: "" };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      const frames = takeLines(input, chunk, MAX_FRAME);
      if (!frames) return this.close(new Error("The response from Codex was too large."));
      for (const line of frames) {
        if (this.closed || !line.trim()) continue;
        try {
          this.receive(JSON.parse(line));
        } catch {
          this.close(new Error("Couldn't read the response from Codex."));
        }
      }
    });
  }

  async initialize() {
    await this.call("initialize", { clientInfo: { name: "gond", title: "Gond", version: "0.1.0" }, capabilities: { experimentalApi: false } });
    this.send({ method: "initialized" });
    return this;
  }

  send(message) {
    if (!this.closed) this.child.stdin.write(JSON.stringify(message) + "\n");
  }

  call(method, params = {}, timeout = 20_000) {
    if (this.closed) return Promise.reject(new Error("Codex isn't running."));
    const id = this.nextId++;
    const pending = Promise.withResolvers();
    const timer = setTimeout(() => {
      this.waiting.delete(id);
      pending.reject(new Error(`Codex didn't answer ${method} in time.`));
    }, timeout);
    this.waiting.set(id, pending);
    this.send({ method, id, params });
    return pending.promise.finally(() => clearTimeout(timer));
  }

  receive({ id, method, params, error, result }) {
    if (method && id === undefined) return this.onEvent?.(method, params ?? {});
    if (method) {
      void Promise.resolve(this.onRequest?.(method, params ?? {})).then(
        (answer) => this.send(answer === undefined ? { id, error: { code: -32601, message: "Unsupported request" } } : { id, result: answer }),
        () => this.send({ id, error: { code: -32603, message: "Request failed" } }),
      );
      return;
    }
    const pending = this.waiting.get(id);
    this.waiting.delete(id);
    if (error) pending?.reject(new Error(error.message));
    else pending?.resolve(result);
  }

  close(error = new Error("Codex closed.")) {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.waiting.values()) pending.reject(error);
    this.waiting.clear();
    const child = this.child;
    if (child.exitCode === null && !child.signalCode) {
      child.stdin.end();
      const timer = setTimeout(() => killTree(child, "SIGKILL"), 3000);
      timer.unref();
      child.once("close", () => clearTimeout(timer));
    }
    this.onExit?.(error);
  }
}

export async function probeCodex(options, read) {
  const client = new CodexClient(options);
  try {
    await client.initialize();
    return await read(client);
  } finally {
    client.close();
  }
}

export async function codexStatus(options) {
  try {
    return await probeCodex(options, async (client) => {
      const { account } = await client.call("account/read", { refreshToken: false });
      return account?.type === "chatgpt"
        ? { status: "ok", email: account.email, detail: account.planType ?? "" }
        : { status: "unauthenticated", detail: "Sign in to Codex." };
    });
  } catch {
    return { status: "error", detail: "Couldn't check your Codex sign-in." };
  }
}

export class CodexSignIn {
  timeoutMs = 10 * 60_000;
  state = "starting";
  startedAt = new Date().toISOString();

  constructor(options, onDone, createClient = (options) => new CodexClient(options)) {
    this.createClient = createClient;
    this.options = options;
    this.onDone = onDone;
  }

  start() {
    this.timer = setTimeout(() => this.finish("Sign-in timed out. Try again."), this.timeoutMs);
    this.client = this.createClient({
      ...this.options,
      onExit: () => this.finish("Codex stopped during sign-in. Try again."),
      onEvent: (method, params) => {
        if (method !== "account/login/completed" || !this.loginId || params.loginId !== this.loginId) return;
        this.finish(params.success ? null : "ChatGPT didn't complete sign-in. Try again.");
      },
    });
    void this.client.initialize().then((client) => client.call("account/login/start", { type: "chatgptDeviceCode" })).then((login) => {
      if (this.state !== "starting") return;
      const url = new URL(login.verificationUrl);
      if (url.protocol !== "https:" || !/^(?:[a-z0-9-]+\.)*(?:openai\.com|chatgpt\.com)$/.test(url.hostname) || !login.loginId || !login.userCode) throw new Error("Bad device code");
      this.loginId = login.loginId;
      this.url = url.href;
      this.deviceCode = login.userCode;
      this.state = "waiting";
    }).catch(() => this.finish("Couldn't start Codex sign-in. Check that device code login is enabled in ChatGPT and try again."));
  }

  finish(error) {
    if (this.state === "done" || this.state === "failed") return;
    clearTimeout(this.timer);
    this.state = error ? "failed" : "done";
    this.error = error;
    this.url = null;
    this.deviceCode = null;
    this.client?.close();
    if (!error) this.onDone();
  }

  cancel() {
    if (this.state === "waiting") void this.client.call("account/login/cancel", { loginId: this.loginId }).catch(() => undefined);
    this.finish("Sign-in canceled.");
  }

  view() {
    return { engine: "codex", state: this.state, url: this.url ?? null, needsCode: false, deviceCode: this.deviceCode ?? null, error: this.error ?? null, startedAt: this.startedAt };
  }
}
