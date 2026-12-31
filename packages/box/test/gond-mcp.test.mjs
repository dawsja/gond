import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentSession } from "../agents.mjs";
import { createProtocolLogger, toolResultContent } from "../bridge.mjs";
import { handleRpc, mcpContent, takeLines } from "../gond-mcp.mjs";

test("line framing scans new chunks, preserves split CRLF and limits each complete or pending frame", () => {
  const input = { pending: "" };
  for (let i = 0; i < 100; i++) assert.deepEqual(takeLines(input, "abc"), []);
  assert.deepEqual(takeLines(input, "\r"), []);
  assert.deepEqual(takeLines(input, "\n\nnext\r\nlast"), ["abc".repeat(100), "", "next"]);
  assert.deepEqual(takeLines(input, "\n1234\n", 4), ["last", "1234"]);
  assert.deepEqual(takeLines(input, "1234", 4), []);
  assert.equal(takeLines(input, "5", 4), null);
  assert.equal(takeLines(input, "5\n", 4), null);
  assert.equal(takeLines({ pending: "" }, "12345\n", 4), null);
});

const PNG = Buffer.from("iVBORw0KGgo=", "base64").toString("base64");

function stubBridge(answer) {
  const calls = [];
  const bridge = async (method, params) => {
    calls.push({ method, params });
    return typeof answer === "function" ? answer(method, params) : answer;
  };
  return { bridge, calls };
}

test("tools/list preserves per-tool metadata", async () => {
  const tools = [{ name: "message_bot", inputSchema: { type: "object" }, _meta: { "anthropic/alwaysLoad": true, "example/other": "kept" } }, { name: "other", inputSchema: { type: "object" } }];
  const { bridge, calls } = stubBridge({ tools });
  const reply = await handleRpc({ jsonrpc: "2.0", id: 6, method: "tools/list" }, bridge);
  assert.deepEqual(reply.result.tools, tools);
  assert.deepEqual(calls, [{ method: "tools/list", params: {} }]);
});

test("a text answer is one text part, as always", async () => {
  const { bridge, calls } = stubBridge({ content: "done" });
  const reply = await handleRpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "send_message", arguments: { text: "hi" } } }, bridge);
  assert.deepEqual(reply, { jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text: "done" }], isError: false } });
  assert.deepEqual(calls, [{ method: "tools/call", params: { name: "send_message", arguments: { text: "hi" } } }]);
});

test("a background Codex call carries only its turn id from the request metadata", async () => {
  const { bridge, calls } = stubBridge({ content: "ok" });
  const _meta = { "x-codex-turn-metadata": { turn_id: "turn-1", session_id: "session" } };
  await handleRpc({ id: 9, method: "tools/call", params: { name: "ask_approval", _meta } }, bridge);
  assert.deepEqual(calls, [{ method: "tools/call", params: { name: "ask_approval", arguments: {}, turnId: "turn-1" } }]);
});

test("an answer with parts keeps its text and its image", async () => {
  const { bridge } = stubBridge({ content: [{ type: "text", text: "The screen after the click." }, { type: "image", data: PNG, mimeType: "image/png" }], isError: false });
  const reply = await handleRpc({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "computer", arguments: { actions: [{ type: "click", x: 1, y: 2 }] } } }, bridge);
  assert.deepEqual(reply.result, {
    content: [
      { type: "text", text: "The screen after the click." },
      { type: "image", data: PNG, mimeType: "image/png" },
    ],
    isError: false,
  });
});

test("an error answer is still marked, and an odd answer is text", async () => {
  const { bridge } = stubBridge({ content: "No such bot", isError: true });
  const reply = await handleRpc({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "ask_bot", arguments: {} } }, bridge);
  assert.deepEqual(reply.result, { content: [{ type: "text", text: "No such bot" }], isError: true });
  assert.deepEqual(mcpContent({ ok: true }), [{ type: "text", text: '{"ok":true}' }]);
  assert.deepEqual(mcpContent(undefined), [{ type: "text", text: '""' }]);
  assert.deepEqual(mcpContent([{ type: "video", data: "x" }]), [{ type: "text", text: '[{"type":"video","data":"x"}]' }]);
  assert.deepEqual(mcpContent([{ type: "text", text: "a" }, { type: "video" }]), [{ type: "text", text: "a" }]);
});

test("a tool call without a name, and a bridge that fails, are JSON-RPC errors", async () => {
  const { bridge } = stubBridge(() => {
    throw new Error("The box went away");
  });
  assert.equal((await handleRpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {} }, bridge)).error.code, -32602);
  assert.equal((await handleRpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "x" } }, bridge)).error.message, "The box went away");
  assert.equal(await handleRpc({ jsonrpc: "2.0", method: "notifications/initialized" }, bridge), null);
});

test("the box takes a string or checked parts as a tool result", () => {
  assert.equal(toolResultContent("plain"), "plain");
  assert.equal(toolResultContent({ a: 1 }), '{"a":1}');
  assert.equal(toolResultContent(undefined), '""');
  assert.deepEqual(toolResultContent([{ type: "text", text: "t", extra: 1 }]), [{ type: "text", text: "t" }]);
  assert.deepEqual(toolResultContent([{ type: "image", data: PNG, mimeType: "image/jpeg" }]), [{ type: "image", data: PNG, mimeType: "image/jpeg" }]);
  const bad = (value, pattern) => assert.throws(() => toolResultContent(value), (error) => error.status === 400 && pattern.test(error.message));
  bad([], /at least one part/);
  bad([null], /must be an object/);
  bad([{ type: "text" }], /needs text/);
  bad([{ type: "image", mimeType: "image/png" }], /base64/);
  bad([{ type: "image", data: "not base64!", mimeType: "image/png" }], /base64/);
  bad([{ type: "image", data: PNG, mimeType: "image/gif" }], /image\/png or image\/jpeg/);
  bad([{ type: "image", data: "A".repeat(4 * 1024 * 1024 + 4), mimeType: "image/png" }], /larger than 3 MB/);
  bad([{ type: "audio", data: PNG }], /Unknown part type/);
});

test("protocol tracing rotates across agents and keeps no prompts, tool arguments or image bytes", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gond-log-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "protocol.ndjson");
  const log = createProtocolLogger(file, 210);
  const session = new AgentSession({ id: "a", log });
  session.onMessage({ type: "user", message: { content: [{ type: "text", text: "private" }, { type: "image", source: { data: "AAAA" } }] } });
  session.onMessage({ type: "user", message: { content: [{ type: "tool_result", content: [{ type: "image", source: { data: "BBBB" } }] }] } });
  await session.onBridgeMessage({ destroyed: true }, JSON.stringify({ method: "tools/call", params: { arguments: { text: "private" } } }));
  await log("b", "out", "system");
  assert.deepEqual(fs.readdirSync(dir).sort(), ["protocol.ndjson", "protocol.ndjson.1"]);
  const events = [file + ".1", file].flatMap((name) => {
    assert.ok(fs.statSync(name).size <= 210);
    return fs.readFileSync(name, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  });
  assert.deepEqual(events.map(({ at, ...event }) => event), [
    { id: "a", direction: "out", type: "user" },
    { id: "a", direction: "out", type: "user" },
    { id: "a", direction: "mcp", type: "tools/call" },
    { id: "b", direction: "out", type: "system" },
  ]);
});
