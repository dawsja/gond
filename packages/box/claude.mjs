import { execFile, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { PassThrough } from "node:stream";
import { query } from "@anthropic-ai/claude-agent-sdk";
import path from "node:path";
import { killTree } from "./bridge.mjs";

const sdkRequire = createRequire(import.meta.resolve("@anthropic-ai/claude-agent-sdk"));
const cliPackage = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`;
export const CLAUDE_BIN = process.env.CLAUDE_BIN || path.join(path.dirname(sdkRequire.resolve(`${cliPackage}/package.json`)), process.platform === "win32" ? "claude.exe" : "claude");

export function sdkOptions({ bin = CLAUDE_BIN, cwd, env, uid, gid }, onSpawn) {
  return {
    cwd, env, pathToClaudeCodeExecutable: bin, strictMcpConfig: true, mcpServersDelivery: "initialize", settingsDelivery: "initialize",
    spawnClaudeCodeProcess({ command, args, cwd, env, signal }) {
      const child = spawn(command, args, {
        cwd, env, signal, detached: true, windowsHide: true,
        ...(uid !== undefined ? { uid, gid } : {}),
        stdio: ["pipe", "pipe", "pipe"],
      });
      onSpawn?.(child);
      return child;
    },
  };
}

const CLAUDE_CHECK_MODEL = "haiku";
const CLAUDE_CHECK_TIMEOUT_MS = 30_000;

export function queryClaude({ bin = CLAUDE_BIN, args, env, uid, gid, timeoutMs }) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, {
      env, timeout: timeoutMs, killSignal: "SIGKILL", windowsHide: true,
      ...(uid !== undefined ? { uid, gid } : {}),
    }, (error, stdout, stderr) => {
      if (error && !stdout) reject(error);
      else resolve({ stdout, stderr });
    });
  });
}

export const NOT_SIGNED_IN = /not logged in|please run \/login|invalid api key|authentication|unauthori[sz]ed|oauth token/i;

function classifyCheck({ spawnError, exitCode, output }) {
  if (spawnError) {
    return spawnError.code === "ENOENT" || spawnError.code === "EACCES" ? "missing" : "error";
  }
  if (exitCode === 0 && !NOT_SIGNED_IN.test(output ?? "")) return "ok";
  if (NOT_SIGNED_IN.test(output ?? "")) return "unauthenticated";
  return "error";
}

function probe(options, timeoutMs) {
  let child;
  const abortController = new AbortController();
  const stop = () => {
    if (child?.pid && child.exitCode === null && !child.signalCode) killTree(child, "SIGTERM");
  };
  const timer = setTimeout(() => {
    stop();
    abortController.abort();
  }, timeoutMs);
  return {
    options: { ...sdkOptions(options, (process) => { child = process; }), persistSession: false, abortController },
    close(stream) {
      clearTimeout(timer);
      stop();
      stream?.close();
    },
  };
}

export async function checkClaude(options) {
  let stream;
  let output = "";
  const check = probe(options, CLAUDE_CHECK_TIMEOUT_MS);
  try {
    stream = query({ prompt: "reply ok", options: { ...check.options, model: CLAUDE_CHECK_MODEL, tools: [] } });
    for await (const event of stream) {
      if (event.type !== "result") continue;
      output = event.result ?? event.errors?.join(" ") ?? "";
      return { status: classifyCheck({ exitCode: event.is_error ? 1 : 0, output }), detail: output.slice(0, 300) };
    }
    return { status: "error", detail: "Claude Code didn't answer." };
  } catch (error) {
    return { status: NOT_SIGNED_IN.test(error.message) ? "unauthenticated" : classifyCheck({ spawnError: error }), detail: error.message.slice(0, 300) };
  } finally {
    check.close(stream);
  }
}

export async function claudeModelInfo({ timeoutMs = 15_000, ...options }) {
  const prompt = new PassThrough({ objectMode: true });
  const check = probe(options, timeoutMs);
  let stream;
  try {
    stream = query({ prompt, options: { ...check.options, settingSources: ["user", "project", "local"], settings: { disableAllHooks: true } } });
    return await stream.supportedModels();
  } catch {
    return null;
  } finally {
    prompt.end();
    check.close(stream);
  }
}
