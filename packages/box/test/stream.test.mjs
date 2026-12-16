import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { AgentSession, sessionOptions, streamText } from "../agents.mjs";

test("a reply's words come through as the model writes them, and a tool call ends the text before it", () => {
  assert.deepEqual(streamText({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } }), { type: "text_delta", text: "Hel" });
  assert.deepEqual(streamText({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t", name: "Bash" } }), { type: "text_end" });
  assert.deepEqual(streamText({ type: "content_block_start", index: 1, content_block: { type: "server_tool_use", id: "t", name: "web_search" } }), { type: "text_end" });
  assert.deepEqual(streamText({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t", name: "mcp__gond__delegate_bot" } }), { type: "text_delta", text: "\n\n" });
  assert.equal(streamText({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: "hmm" } }), null);
  assert.equal(streamText({ type: "content_block_delta", delta: { type: "input_json_delta", partial_json: "{" } }), null);
  assert.equal(streamText({ type: "message_stop" }), null);
});

test("the CLI is asked for partial messages, and only the top level's words reach the turn", async () => {
  assert.equal(sessionOptions({}).includePartialMessages, true);

  const session = new AgentSession({ id: "stream-test", cwd: "/tmp", env: {}, socketDir: "/tmp", mcpScript: "/dev/null" });
  session.child = { exitCode: null, killed: false };
  session.input = { write: () => true };
  const events = [];
  const turn = session.turnWith({ prompt: "hi", timeoutMs: 60_000, onEvent: (event) => events.push(event), systemPrompt: "" });
  const emit = (event) => session.onMessage(event);
  emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi " } } });
  emit({ type: "stream_event", parent_tool_use_id: "sub", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "subagent" } } });
  emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "there" } } });
  emit({ type: "result", result: "Hi there" });
  const done = await turn;
  assert.equal(done.text, "Hi there");
  assert.deepEqual(events.filter((event) => event.type === "text_delta").map((event) => event.text), ["Hi ", "there"]);
  assert.ok(!events.some((event) => event.type === "line" && event.line.includes("stream_event")));
});

// A test that starts a CLI stops it however the test ends, or a leftover child keeps the runner from exiting.
function cleanUp(t, session, dir) {
  t.after(async () => {
    await session.close({ keepSession: false }).catch(() => undefined);
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

async function launches(file, count) {
  for (let i = 0; i < 100; i += 1) {
    const lines = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean) : [];
    if (lines.length >= count) return lines;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`the CLI wasn't launched ${count} time(s)`);
}

for (const failure of ["result", "exception"]) test(`an SDK ${failure} before init reports a missing conversation so the box can send the full prompt`, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gond-sdk-"));
  const session = new AgentSession({
    id: "resume", cwd: dir, env: {}, socketDir: dir, mcpScript: "/dev/null",
    query({ prompt, options }) {
      session.child = { exitCode: null, killed: false };
      assert.equal(options.resume, "lost");
      return (async function* () {
        for await (const message of prompt) {
          assert.equal(message.message.content, "hi");
          if (failure === "exception") throw new Error("No conversation found");
          session.child.exitCode = 1;
          yield { type: "result", is_error: true, errors: ["No conversation found with session ID: lost"] };
          return;
        }
      })();
    },
  });
  cleanUp(t, session, dir);
  session.sessionId = "lost";
  await session.ensure({ model: "opus", tools: [], systemPrompt: "" });
  const done = await session.turnWith({ prompt: "hi", timeoutMs: 2000, onEvent() {}, systemPrompt: "" });
  assert.equal(done.resumeFailed, true);
});

test("on an API key, a refused key ends the turn at once with words instead of minutes of retries", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gond-refused-"));
  const session = new AgentSession({
    id: "refused-test", cwd: dir, env: {}, socketDir: dir, mcpScript: "/dev/null",
    query({ prompt }) {
      session.child = { exitCode: null, killed: false, kill() {} };
      return (async function* () {
        for await (const message of prompt) {
          assert.equal(message.message.content, "hi");
          yield { type: "system", subtype: "api_retry", error_status: 401 };
          return;
        }
      })();
    },
  });
  cleanUp(t, session, dir);
  await session.ensure({ model: "opus", tools: [], systemPrompt: "", access: { kind: "api", baseUrl: "http://api:8790/api/llm/anthropic", token: "tok_abcdefghijklmnop" } });
  const started = Date.now();
  const done = await session.turnWith({ prompt: "hi", timeoutMs: 20_000, onEvent: () => undefined, systemPrompt: "" });
  assert.equal(done.ok, false);
  assert.equal(done.stopReason, "refused");
  assert.match(done.error, /turned down your API key/);
  assert.ok(Date.now() - started < 10_000);
});

test("moving between the plan and a key starts a fresh session instead of resuming one the new model can't hold", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gond-backend-"));
  const bin = path.join(dir, "claude");
  const calls = path.join(dir, "calls.txt");
  fs.writeFileSync(bin, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2.1.309 (Claude Code)"; exit 0; fi\necho "$*" >> ${calls}\nsleep 30\n`, { mode: 0o755 });
  const session = new AgentSession({ id: "backend-test", cwd: dir, env: {}, socketDir: dir, mcpScript: "/dev/null", bin });
  cleanUp(t, session, dir);
  session.sessionId = "s-from-the-plan";
  session.backend = "plan";
  const settings = { model: "k3.1-pro", systemPrompt: "", tools: [] };
  const onPlan = await session.ensure({ ...settings, model: "opus" });
  assert.equal(onPlan.resumed, true);
  // The plan's CLI has written how it was launched before the switch stops it; on a slow machine it hadn't yet.
  const [first] = await launches(calls, 1);
  assert.match(first, /--resume[= ]s-from-the-plan/);
  const onKey = await session.ensure({ ...settings, access: { kind: "api", baseUrl: "http://api:8790/api/llm/anthropic", token: "tok_abcdefghijklmnop", smallModel: "k3.1-pro" } });
  assert.equal(onKey.resumed, false);
  assert.notEqual(session.sessionId, "s-from-the-plan");
  assert.match(session.backend, /^api:/);
  const [, second] = await launches(calls, 2);
  assert.match(second, /--session-id[= ]/);
  assert.doesNotMatch(second, /s-from-the-plan/);
});
