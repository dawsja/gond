import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { setImmediate as next } from "node:timers/promises";
import { AgentSession } from "../agents.mjs";
import { CodexSession } from "../codex.mjs";
import { createSessionStore } from "../sessions.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const options = { id: "bot--chat", cwd: process.cwd(), env: {}, mcpScript: "gond-mcp.mjs" };
const settings = { model: "model-a", maxTurns: 20, systemPrompt: "system", tools: [] };
const turn = (session, emit, signal) => session.turnWith({ prompt: "hello", systemPrompt: "system", timeoutMs: 3000, onEvent: emit, signal });

function claudeFixture(t) {
  let launches = 0;
  const session = new AgentSession({
    ...options,
    query({ prompt }) {
      launches++;
      session.child = { exitCode: null, killed: false };
      return (async function* () {
        for await (const _line of prompt) {
          yield { type: "result", result: "reply" };
        }
      })();
    },
  });
  session.listen = async () => "socket";
  session.stopChild = async () => {};
  t.after(() => session.close());
  return { session, launches: () => launches };
}

test("new work waits for idle shutdown before reusing the socket and saved session", async (t) => {
  const { session, launches } = claudeFixture(t);
  await session.ensure(settings);
  const id = session.sessionId;
  const closing = Promise.withResolvers();
  session.closeBridge = () => closing.promise;
  const stop = session.close({ keepSession: true });
  const wake = session.ensure(settings);
  await next();
  const before = launches();
  closing.resolve();
  await stop;
  const resumed = await wake;
  assert.equal(before, 1);
  assert.equal(resumed.launched, true);
  assert.equal(resumed.resumed, true);
  assert.equal(session.sessionId, id);
  assert.equal((await turn(session, () => {})).text, "reply");
});

test("Codex waits for the old worker to exit before opening the next bridge", async (t) => {
  const session = new CodexSession(options);
  const exited = Promise.withResolvers();
  const events = [];
  session.sessionId = "resume-me";
  session.child = { exitCode: null, killed: false };
  session.client = { close() { events.push("close"); }, exited: exited.promise };
  session.listen = async () => {
    events.push("listen");
    throw new Error("end of fixture");
  };
  t.after(() => session.close());
  const closing = session.close();
  const wake = assert.rejects(session.ensure(settings), /end of fixture/);
  await next();
  events.push("exited");
  exited.resolve();
  await Promise.all([closing, wake]);
  assert.deepEqual(events, ["close", "exited", "listen"]);
  assert.equal(session.sessionId, "resume-me");
});

test("repeated sleep, wake, model switches and interruption preserve a single reply and release pending work", async (t) => {
  const { session } = claudeFixture(t);
  await session.ensure(settings);
  const id = session.sessionId;
  for (let i = 0; i < 30; i++) {
    if (i % 3 === 0) await session.close();
    await session.ensure({ ...settings, model: i % 2 ? "model-a" : "model-b" });
    const cancelled = i % 4 === 0;
    const result = await turn(session, () => {}, cancelled ? AbortSignal.abort() : undefined);
    assert.equal(result.ok, !cancelled);
    assert.equal(result.text, cancelled ? "" : "reply");
    assert.equal(session.sessionId, id);
    assert.equal(session.pendingCalls.size, 0);
    assert.equal(session.turn, null);
    assert.ok(session.idleTimer);
  }
  await session.ensure({ ...settings, access: { kind: "api", token: "fixture", baseUrl: "https://example.test" } });
  assert.notEqual(session.sessionId, id);
});

for (const Provider of [AgentSession, CodexSession]) {
  test(`${Provider.name} a cancelled turn cannot consume a memory correction before it reaches the worker`, async (t) => {
    const session = new Provider(options);
    const sent = [];
    session.sessionId = "warm";
    session.child = { exitCode: null, killed: false };
    session.input = { write: (message) => sent.push(JSON.stringify(message)), end() {} };
    session.stopChild = async () => {};
    session.client = { async call(_method, params) { sent.push(JSON.stringify(params)); return { turn: { id: "fresh" } }; }, close() {} };
    t.after(() => session.close());
    session.systemPromptText = "## Memory\nOffice in Leeds";
    const ask = (signal) => session.turnWith({ prompt: "Where?", systemPrompt: "## Memory\nOffice in York", onEvent() {}, timeoutMs: 3000, signal });
    assert.equal((await ask(AbortSignal.abort())).ok, false);
    assert.equal(sent.length, 0);
    assert.ok(session.idleTimer);
    const pending = ask();
    await next();
    if (session.engine === "claude") session.onMessage({ type: "result", result: "York" });
    else session.notify("turn/completed", { turn: { id: "fresh", status: "completed" } });
    assert.equal((await pending).ok, true);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /Office in York/);
    assert.doesNotMatch(sent[0], /Leeds/);
  });

  test(`${Provider.name} disconnect while waiting for approval rejects late replies and keeps one saved session`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gond-disconnect-"));
    const file = path.join(dir, "sessions.json");
    const session = new Provider(options);
    const claude = session.engine === "claude";
    const events = [];
    const calls = [];
    session.sessionId = "fixture-session";
    session.child = { exitCode: null, killed: false };
    session.input = { write() { calls.push("start"); }, end() {} };
    session.stopChild = async () => {};
    session.client = { call: async (method) => { calls.push(method); return { turn: { id: "one" } }; }, close() {} };
    t.after(async () => { await session.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const pending = turn(session, (event) => events.push(event));
    await next();
    if (claude) session.onMessage({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "partial" } } });
    else session.notify("item/agentMessage/delta", { threadId: session.sessionId, turnId: "one", delta: "partial" });
    const permission = session.askPermission("Bash", { command: "ls" });
    const [call] = events.filter((event) => event.type === "tool_call");
    assert.equal(events.filter((event) => event.type === "text_delta").length, 1);
    assert.ok(call);
    await session.close();
    assert.equal(session.answerTool(call.callId, { content: '{"behavior":"allow"}' }), false);
    assert.equal((await permission).allow, false);
    if (claude) session.onMessage({ type: "result", result: "late" });
    else session.notify("turn/completed", { turn: { id: "one", status: "completed" } });
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(session.turn, null);
    assert.equal(session.pendingCalls.size, 0);
    assert.equal(calls.length, 1);
    assert.equal(events.filter((event) => event.type === "tool_call").length, 1);
    createSessionStore(file).remember(session.id, { user: "owner", engine: session.engine, sessionId: session.sessionId });
    assert.equal(createSessionStore(file).get(session.id, "owner", session.engine), "fixture-session");
  });
}

test("idle release actually reaps the worker and preserves the session id", async () => {
  const session = new AgentSession(options);
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { detached: true, windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });
  session.child = child;
  session.sessionId = "saved";
  await session.close({ keepSession: true });
  assert.ok(child.exitCode !== null || child.signalCode);
  assert.equal(session.running, false);
  assert.equal(session.sessionId, "saved");
});
