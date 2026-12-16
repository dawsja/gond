import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { setImmediate as next } from "node:timers/promises";
import { CodexSignIn } from "../codex-client.mjs";
import { CodexSession } from "../codex.mjs";

function fixture(t) {
  const session = new CodexSession({ id: "test", cwd: "/home/test", env: { CODEX_HOME: "/home/test/.codex" } });
  session.child = { exitCode: null, killed: false };
  session.model = "test-model";
  session.sessionId = "thread";
  const events = [];
  const requests = [];
  session.client = {
    async call(method, params) {
      requests.push({ method, params });
      if (method === "turn/start") return { turn: { id: "turn" } };
      if (method === "turn/steer") return { turnId: "turn" };
      if (method === "fs/readFile") return { dataBase64: "cGljdHVyZQ==" };
    },
    close() {},
  };
  t.after(() => session.close());
  const notify = (method, params) => session.notify(method, { threadId: "thread", turnId: "turn", ...params });
  const result = session.turnWith({
    prompt: "edit this", systemPrompt: "", images: [{ data: "YQ==", mediaType: "image/png" }],
    timeoutMs: 2000, onEvent: (event) => events.push(event),
  });
  notify("turn/started", { turn: { id: "turn" }, turnId: undefined });
  return { session, notify, requests, events, result };
}

test("a Codex turn streams, steers, accounts once, and delivers each finished image once", async (t) => {
  const { session, notify, requests, events, result } = fixture(t);
  assert.equal(requests[0].params.input[1].url, "data:image/png;base64,YQ==");
  assert.equal(await session.steer("use blue"), true);
  assert.equal(requests[1].params.expectedTurnId, "turn");
  notify("item/agentMessage/delta", { delta: "ignore", threadId: "other" });
  notify("item/agentMessage/delta", { delta: "ignore", turnId: "old" });
  notify("item/agentMessage/delta", { delta: "Here" });
  notify("item/completed", { item: { type: "agentMessage", text: "Here it is." } });
  const item = { id: "i", type: "imageGeneration", status: "completed", result: "YWJj" };
  notify("item/started", { item: { type: item.type, id: item.id } });
  notify("item/completed", { item });
  notify("item/completed", { item });
  notify("item/completed", { item: { ...item, id: "saved", result: null, savedPath: "/home/test/.codex/generated_images/thread/file.png" } });
  for (let i = 0; i < 2; i++) notify("thread/tokenUsage/updated", { tokenUsage: { last: { inputTokens: 20, cachedInputTokens: 12, outputTokens: 5 }, total: { totalTokens: 91 } } });
  notify("account/rateLimits/updated", { rateLimits: { primary: { usedPercent: 12, resetsAt: 1800000000 } } });
  notify("turn/completed", { turn: { id: "turn", status: "completed" } });
  assert.equal((await result).text, "Here it is.");
  assert.deepEqual(events.filter((e) => e.type === "text_delta").map((e) => e.text), ["Here"]);
  assert.deepEqual(events.filter((e) => e.type === "picture" && e.state === "done").map((e) => e.data), ["YWJj", "cGljdHVyZQ=="]);
  assert.deepEqual(events.filter((e) => e.type === "usage").map((e) => e.models["test-model"]), [{ input: 8, output: 5, cacheRead: 12, cacheWrite: 0 }]);
  assert.equal(events.find((e) => e.type === "limits").limits.session.used, 0.12);
});

test("file-backed Codex pictures stay inside the generated image directories", async (t) => {
  const { notify, requests, events, result } = fixture(t);
  const item = { type: "imageGeneration", status: "completed", fileId: "file" };
  const savedPath = path.resolve("/home/test/generated_images/thread/one.png");
  notify("item/completed", { item: { ...item, id: "good", savedPath } });
  notify("item/completed", { item: { ...item, id: "bad", savedPath: "/home/test/.codex/generated_images/../auth.json" } });
  notify("turn/completed", { turn: { id: "turn", status: "completed" } });
  assert.equal((await result).ok, false);
  assert.deepEqual(requests.filter((req) => req.method === "fs/readFile").map((req) => req.params.path), [savedPath]);
  assert.deepEqual(events.filter((e) => e.type === "picture" && e.state === "failed").map((e) => e.id), ["bad"]);
});

test("Codex approval is scoped to one active turn, and cancellation frees pending prompts", async (t) => {
  const { session, events, requests, result } = fixture(t);
  const ask = (threadId) => session.approve("item/commandExecution/requestApproval", { threadId, turnId: "turn", command: "pwd" });
  assert.equal((await ask("other")).decision, "decline");
  const first = ask("thread");
  const approval = events.at(-1);
  assert.equal(approval.name, "permission");
  assert.equal(approval.input.tool_name, "Bash");
  session.answerTool(approval.callId, { content: '{"behavior":"allow"}' });
  assert.equal((await first).decision, "accept");
  const second = ask("thread");
  session.kill();
  assert.equal((await second).decision, "decline");
  assert.equal(requests.at(-1).method, "turn/interrupt");
  assert.equal((await result).stopReason, "interrupted");
});

test("a device sign-in sends only the verification URL and code and clears both when finished", async (t) => {
  let completed = false;
  const calls = [];
  const call = async (method, params) => {
    calls.push([method, params]);
    return { loginId: "match", verificationUrl: "https://auth.openai.com/codex/device", userCode: "TEST-1234", accessToken: "never expose" };
  };
  const job = new CodexSignIn({}, () => { completed = true; }, ({ onEvent }) => ({
    onEvent, call, initialize: async () => ({ call }), close() {},
  }));
  t.after(() => job.cancel());
  job.start();
  await next();
  assert.deepEqual(calls[0], ["account/login/start", { type: "chatgptDeviceCode" }]);
  assert.equal(job.view().deviceCode, "TEST-1234");
  assert.equal(JSON.stringify(job.view()).includes("never expose"), false);
  job.client.onEvent("account/login/completed", { loginId: "different", success: true });
  assert.equal(completed, false);
  job.client.onEvent("account/login/completed", { loginId: "match", success: true });
  assert.equal(completed, true);
  assert.equal(job.view().deviceCode, null);
  assert.equal(job.view().url, null);
});

test("canceling a Codex sign-in discards its code and ignores late success", async () => {
  let closed = false;
  let canceled;
  const job = new CodexSignIn({}, () => assert.fail("completed after cancel"), ({ onEvent }) => ({
    onEvent, close() { closed = true; },
    async call(method, params) { canceled = [method, params]; },
    initialize: async () => ({ call: async () => ({ loginId: "one", verificationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD" }) }),
  }));
  job.start();
  await next();
  assert.equal(job.view().state, "waiting");
  job.cancel();
  job.client.onEvent("account/login/completed", { loginId: "one", success: true });
  assert.deepEqual(canceled, ["account/login/cancel", { loginId: "one" }]);
  assert.equal(closed, true);
  assert.equal(job.view().state, "failed");
  assert.equal(job.view().deviceCode, null);
});
