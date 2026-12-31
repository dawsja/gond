import { afterEach, beforeEach, expect, test } from "bun:test";
import { botInputSchema } from "@gond/shared";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBot, updateBot } from "../src/data/bots.ts";
import { createMcpServer } from "../src/data/mcp.ts";
import { nativeMcpTools } from "../src/mcp-client.ts";
import { readMemory, writeMemory } from "../src/data/memories.ts";
import { getThread, listMessages, postMessage, recentMessages } from "../src/data/threads.ts";
import { subscribe } from "../src/events.ts";
import { getSummary, setSummary, unsummarized } from "../src/data/summaries.ts";
import { updateAi } from "../src/data/ai.ts";
import { agentSession } from "../src/data/sessions.ts";
import { ensureDatabase, resetDbReady } from "../src/db/init.ts";
import { closeDb } from "../src/db/sqlite.ts";
import { answerMessage, botTurn, postFromPerson, promptFor } from "../src/responder.ts";
import { agentToolsFor, clipToolResult } from "../src/driver.ts";
import { toolList } from "../src/native.ts";
import { clippedLines } from "../src/transcript.ts";
import { saveMemory } from "../src/tools.ts";
import { memoryForTurn } from "../src/memory-moves.ts";

const owner = "test-continuity";
const keys = ["GOND_DATA_DIR", "GOND_BOX_URL", "GOND_BOX_TOKEN"];
let dir: string, previous: (string | undefined)[];

beforeEach(() => {
  previous = keys.map((key) => process.env[key]);
  dir = mkdtempSync(join(tmpdir(), "gond-continuity-"));
  process.env.GOND_DATA_DIR = dir;
  closeDb();
  resetDbReady();
});

afterEach(() => {
  closeDb();
  resetDbReady();
  keys.forEach((key, i) => {
    if (previous[i] === undefined) delete process.env[key];
    else process.env[key] = previous[i];
  });
  rmSync(dir, { recursive: true, force: true });
});

function chat() {
  const bot = createBot(botInputSchema.parse({ name: "Helper", notify: false }), owner);
  const thread = getThread(bot.threadId)!;
  const ask = (body: string) => postMessage({ threadId: thread.id, author: "you", body });
  return { bot, thread, ask };
}

test("parallel MCP listings keep server order and a failed server gets a break between attempts", async () => {
  const { bot, thread } = chat();
  const betaListed = Promise.withResolvers<void>();
  let attempts = 0;
  const fake = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const { id, method } = await request.json() as { id: number; method: string };
      const path = new URL(request.url).pathname;
      if (path === "/offline") {
        attempts++;
        return new Response(null, { status: 503 });
      }
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      if (method === "initialize") return Response.json({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18", capabilities: {} } });
      if (path === "/alpha") await betaListed.promise;
      else betaListed.resolve();
      return Response.json({ jsonrpc: "2.0", id, result: { tools: [{ name: "search" }] } });
    },
  });
  try {
    for (const name of ["alpha", "beta", "offline"]) {
      createMcpServer({ name, transport: "http", url: `${fake.url.origin}/${name}`, headers: {}, args: [], env: {}, enabled: true }, owner);
    }
    const load = async () => Object.keys((await nativeMcpTools({ bot, thread })).tools);
    expect(await load()).toEqual(["mcp__alpha__search", "mcp__beta__search"]);
    expect(await load()).toEqual(["mcp__alpha__search", "mcp__beta__search"]);
    expect(attempts).toBe(1);
  } finally {
    fake.stop(true);
  }
});

test("large results and summary lines keep final corrections at the same input size as many short ones", () => {
  const { bot, ask } = chat();
  const text = "FIRST " + "word ".repeat(9_999) + "LAST";
  const short = text.match(/.{1,1000}/g)!;
  expect(short.map((s) => clipToolResult(s)).join("")).toBe(text);
  const large = clipToolResult(text);
  expect(large.startsWith("FIRST")).toBe(true);
  expect(large.endsWith("LAST")).toBe(true);
  expect(large.length).toBeLessThanOrEqual(24_000);
  expect(clipToolResult(large)).toBe(large);
  const line = clippedLines([ask(text)], [bot], bot);
  expect(line).toContain("FIRST");
  expect(line.endsWith("LAST")).toBe(true);
  expect(line.length).toBeLessThan(1600);
});

test("a summary boundary includes every message once even with identical timestamps", () => {
  const { thread, ask } = chat();
  for (let i = 0; i < 8; i++) ask(String(i));
  const stamp = "2026-03-03T12:00:00.000Z";
  ensureDatabase().query("UPDATE gond_messages SET created_at = ?").run(stamp);
  const old = unsummarized(thread.id, 3, null);
  expect(old.map((m) => m.body)).toEqual(["0", "1", "2", "3", "4"]);
  setSummary(thread.id, "First five", stamp, old.at(-1)!.id);
  closeDb();
  resetDbReady();
  for (let i = 8; i < 11; i++) ask(String(i));
  const prior = getSummary(thread.id)!;
  expect(unsummarized(thread.id, 3, prior.through, prior.throughId).map((m) => m.body)).toEqual(["5", "6", "7"]);
});

test("a correction survives a summary, warm context and reopening, and a stale writer cannot resurrect a deleted note", async () => {
  const { bot, thread, ask } = chat();
  const own = { bot: bot.id };
  const read = { own: "Office in Leeds", team: null };
  writeMemory(own, "", read.own);
  const original = ask("Office in Leeds");
  setSummary(thread.id, original.body, original.createdAt, original.id);
  expect(saveMemory(own, "", "Office in York", read)).toEqual({ saved: true });
  const current = ask("Where is the office?");
  expect(await memoryForTurn(null, own)).toBe("Office in York");
  const warm = promptFor(bot, thread, current, [bot], [], { since: original.createdAt, summary: original.body });
  expect(warm).not.toContain("Leeds");
  closeDb();
  resetDbReady();
  expect(await memoryForTurn(null, own)).toBe("Office in York");
  const cold = promptFor(bot, thread, current, [bot], [], { summary: getSummary(thread.id)!.summary });
  expect(cold).toContain("current memory");
  writeMemory(own, "", "");
  expect(saveMemory(own, "", "Office in York\nCoffee at 9", read)).toEqual({ changed: "" });
  expect(readMemory(own)).toBeNull();
});

test("providers receive only one search definition and the internal permission callback stays off the tool list", () => {
  const access = { kind: "anthropic" as const, baseUrl: "https://example.test", token: "fixture", upstream: "https://api.anthropic.com" };
  const tool = { description: "Test", inputSchema: { type: "object", properties: {} }, execute: async () => "ok" };
  const tools = { web_search: tool, ask_approval: tool, delegate_bot: tool };
  expect(toolList(access, {}).length).toBe(0);
  expect(toolList(access, tools).length).toBe(3);
  expect(toolList(access, { ask_approval: tool }).length).toBe(2);
  for (const engine of ["claude", "codex"] as const) {
    const listed = agentToolsFor({ permission: tool, ...tools }, engine);
    expect(listed.map((t) => t.name)).toEqual(Object.keys(tools));
  }
});

function streamTurn(events: unknown[]) {
  const fake = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      if (!new URL(request.url).pathname.endsWith("/turn")) return Response.json({ ok: true });
      return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  process.env.GOND_BOX_URL = fake.url.origin;
  process.env.GOND_BOX_TOKEN = "test";
  return fake;
}

test("a turn that ends on a tool can reuse its progress as the answer without a duplicate", async () => {
  createBot(botInputSchema.parse({ name: "Lead", notify: false }), owner);
  const { bot, thread, ask } = chat();
  updateAi(owner, { engine: "claude", enabled: ["claude"] });
  const fake = streamTurn([
    { type: "text_delta", text: "The report is attached." },
    { type: "text_end" },
    { type: "result", ok: true, text: "The report is attached." },
  ]);
  try {
    const message = ask("Send the report.");
    await botTurn(bot, thread, message);
    expect(listMessages(thread.id).filter((m) => m.author === bot.id).map((m) => [m.kind, m.body, m.answering]))
      .toEqual([["message", "The report is attached.", message.id]]);
  } finally {
    fake.stop(true);
  }
});

for (const engine of ["claude", "codex"] as const) {
  test(`${engine} keeps the acknowledgment in history before clearing the live bubble, without answering early`, async () => {
    createBot(botInputSchema.parse({ name: "Lead", notify: false }), owner);
    const { bot, thread, ask } = chat();
    updateAi(owner, { engine, enabled: [engine] });
    const fake = streamTurn([
      { type: "text_delta", text: "I'll check " },
      { type: "text_delta", text: engine === "codex" ? "sk-123" : "sk-1234567890abcdef now." },
      engine === "codex" ? { type: "text_end", text: "I'll check sk-1234567890abcdef now." } : { type: "text_end" },
      { type: "text_end" },
      { type: "activity", line: "A model-specific notice" },
      { type: "activity", line: "Provider is busy, trying again (1 of 3)", retrying: true },
      { type: "step", step: { id: "search", tool: "WebSearch", input: { query: "Library opening hours" }, status: "running" } },
      { type: "step", step: { id: "search", tool: "WebSearch", input: { query: "Library opening hours" }, status: "done" } },
      { type: "text_delta", text: "NOTHING_NEW" },
      { type: "text_end" },
      { type: "text_delta", text: "They open at" },
      { type: "result", ok: true, text: "They open at 9." },
    ]);
    const history = () => listMessages(thread.id).filter((m) => m.author === bot.id).map((m) => [m.kind, m.body]);
    const posted: string[] = [];
    const activity: (string | null)[] = [];
    let firstClear: string[][] | undefined;
    const unsubscribe = subscribe((event) => {
      if (event.topic === "activity" && event.threadId === thread.id) activity.push(event.line);
      if (event.topic !== "writing" || event.threadId !== thread.id || event.text !== null) return;
      firstClear ??= history();
      if (event.posted) posted.push(event.posted.body);
    });
    try {
      const message = ask("When do they open?");
      expect(await botTurn(bot, thread, message)).toBe("They open at 9.");
      const progress = ["activity", "I'll check *** now."];
      expect(firstClear).toEqual([progress]);
      expect(activity).toEqual(["Thinking…", "Working…", "Retrying…", "Searching…", null]);
      expect(posted).toEqual(["I'll check *** now.", "They open at 9."]);
      closeDb();
      resetDbReady();
      expect(history()).toEqual([progress, ["message", "They open at 9."]]);
      expect(recentMessages(thread.id, 10).map((m) => m.body)).toEqual([message.body, "They open at 9."]);
    } finally {
      unsubscribe();
      fake.stop(true);
    }
  });

  test(`${engine} replaces saved instructions on the next message and keeps the conversation`, async () => {
    const { bot, thread, ask } = chat();
    const agent = `${bot.id}--${thread.id}`;
    updateAi(owner, { engine, enabled: [engine] });
    updateBot(bot.id, { description: "Use the weekly report.\n\n## Format\nAlways include a chart." });
    const turns: { systemPrompt: string; prompt: string; session?: string; followUp?: string }[] = [];
    const closed: string[] = [];
    const launchKeys: (string | undefined)[] = [];
    let refuseClose = false;
    const fake = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (request.method === "DELETE") {
          if (refuseClose) return Response.json({ error: "Still closing" }, { status: 503 });
          closed.push(path);
        }
        if (path.endsWith("/steer")) return Response.json({ steered: true });
        if (!path.endsWith("/turn")) return Response.json({ ok: true });
        const input = await request.json() as typeof turns[number];
        launchKeys.push(agentSession(agent)?.run);
        turns.push(input);
        const result = { type: "result", ok: true, text: "Report ready", sessionId: input.session ?? `session-${turns.length}` };
        return new Response(`data: ${JSON.stringify(result)}\n\n`, { headers: { "Content-Type": "text/event-stream" } });
      },
    });
    process.env.GOND_BOX_URL = `http://127.0.0.1:${fake.port}`;
    process.env.GOND_BOX_TOKEN = "test";
    try {
      await answerMessage(ask("Check the April totals"));
      expect(turns[0]!.systemPrompt).toContain("Always include a chart.");
      expect(launchKeys[0]).toBe(agentSession(agent)!.run);
      updateBot(bot.id, { description: "Use the weekly report." });
      closeDb();
      resetDbReady();
      await answerMessage(ask("Show those totals again"));
      expect(launchKeys[1]).toBe(agentSession(agent)!.run);
      expect(launchKeys[1]).not.toBe(launchKeys[0]);
      expect(closed).toEqual([`/agents/${agent}`]);
      expect(turns[1]!.session).toBeUndefined();
      expect(turns[1]!.followUp).toBeUndefined();
      expect(turns[1]!.systemPrompt).toContain("Use the weekly report.");
      expect(turns[1]!.systemPrompt).not.toContain("Always include a chart.");
      expect(turns[1]!.prompt).toContain("Check the April totals");
      expect(turns[1]!.prompt).toContain("Report ready");
      updateBot(bot.id, { pinned: true });
      writeMemory({ bot: bot.id }, "", "Next report due Friday");
      const pending = answerMessage(ask("Check May too"));
      updateBot(bot.id, { description: "" });
      const next = await postFromPerson(thread, { body: "Now show both months" });
      await pending;
      expect(turns[2]!.session).toBe("session-2");
      expect(turns[2]!.followUp).toContain("Check May too");
      expect(next.steered).toBe(false);
      await answerMessage(next);
      expect(closed).toEqual([`/agents/${agent}`, `/agents/${agent}`]);
      expect(turns[3]!.session).toBeUndefined();
      expect(turns[3]!.systemPrompt).not.toContain("Use the weekly report.");
      expect(turns[3]!.prompt).toContain("Now show both months");

      const prior = agentSession(agent);
      updateBot(bot.id, { description: "Report totals as a table." });
      refuseClose = true;
      await answerMessage(ask("Check June"));
      expect(turns).toHaveLength(4);
      expect(agentSession(agent)).toEqual(prior);
      refuseClose = false;
      await answerMessage(ask("Try June again"));
      expect(closed).toHaveLength(3);
      expect(turns[4]!.session).toBeUndefined();
      expect(turns[4]!.systemPrompt).toContain("Report totals as a table.");
    } finally {
      fake.stop(true);
    }
  });

  test(`${engine} partial text and a late result cannot replace the terminal answer or trigger a second action`, async () => {
    createBot(botInputSchema.parse({ name: "Lead", notify: false }), owner);
    const { bot, thread, ask } = chat();
    updateAi(owner, { engine, enabled: [engine] });
    const requests: { engine: string; tools: { name: string }[]; systemPrompt: string }[] = [];
    const answers: string[] = [];
    const fake = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path.endsWith("/tool-result")) answers.push(((await request.json()) as { callId: string }).callId);
        if (!path.endsWith("/turn")) return Response.json({ ok: true });
        requests.push(await request.json() as typeof requests[number]);
        const complete = { type: "result", ok: true, text: "Final", sessionId: "good", recovered: false };
        const action = { type: "tool_call", name: "list_bots", input: {}, callId: "first" };
        const events = [{ type: "text_delta", text: "partial" }, action, action, complete, { ...action, callId: "late" }, { ...complete, text: "Stale", sessionId: "stale" }];
        return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } });
      },
    });
    process.env.GOND_BOX_URL = `http://127.0.0.1:${fake.port}`;
    process.env.GOND_BOX_TOKEN = "test";
    try {
      const message = ask("Who is on the team?");
      const result = await botTurn(bot, thread, message);
      expect(requests.map((r) => r.engine)).toEqual([engine]);
      expect(result).toBe("Final");
      expect(answers).toEqual(["first"]);
      expect(listMessages(thread.id).filter((m) => m.author === bot.id).map((m) => m.body)).toEqual(["Final"]);
      expect(agentSession(`${bot.id}--${thread.id}`)?.sessionId).toBe("good");
      expect(requests[0]!.tools.map((t) => t.name)).toContain("ask_approval");
      expect(requests[0]!.tools.map((t) => t.name)).not.toContain("permission");
    } finally {
      fake.stop(true);
    }
  });
}

test("a native MCP write with a lost response is held across restart while ordinary reads can repeat", async () => {
  const { bot, thread, ask } = chat();
  const message = ask("Save and check");
  const current = updateBot(bot.id, { approval: "full" })!;
  let reads = 0, writes = 0;
  const fake = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const { id, method, params } = await request.json() as { id: number; method: string; params: { name: string } };
      const ok = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
      if (method === "initialize") return ok({ protocolVersion: "2025-06-18", capabilities: {} });
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      if (method === "tools/list") return ok({ tools: [{ name: "save", annotations: { readOnlyHint: false } }, { name: "lookup", annotations: { readOnlyHint: true } }] });
      if (params.name === "save") {
        writes++;
        return new Response("upstream did not reply", { status: 504 });
      }
      reads++;
      return ok({ content: [{ type: "text", text: "found" }] });
    },
  });
  try {
    createMcpServer({ name: "records", transport: "http", url: `http://127.0.0.1:${fake.port}/mcp`, headers: {}, args: [], env: {}, enabled: true }, owner);
    const load = async () => (await nativeMcpTools({ bot: current, thread, messageId: message.id })).tools;
    await expect((await load()).mcp__records__save!.execute({ id: 7 }, "a")).rejects.toThrow();
    closeDb();
    resetDbReady();
    const tools = await load();
    expect(await tools.mcp__records__save!.execute({ id: 7 }, "b")).toContain("uncertain");
    await tools.mcp__records__lookup!.execute({ id: 7 }, "c");
    await tools.mcp__records__lookup!.execute({ id: 7 }, "d");
    expect([writes, reads]).toEqual([1, 2]);
  } finally {
    fake.stop(true);
  }
});
