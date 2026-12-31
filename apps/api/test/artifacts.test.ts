import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { ARTIFACT_QUOTA, botInputSchema, type ArtifactLibrary, type ArtifactRef } from "@gond/shared";
import { pruneDatabase } from "../src/backup.ts";
import { type Env } from "../src/app.ts";
import { chatMarkdown } from "../src/chat-export.ts";
import { nativeTurn } from "../src/native.ts";
import { threadsRoutes } from "../src/routes/threads.ts";
import { boxRoutes } from "../src/routes/box.ts";
import { staticMarkup } from "../src/artifact-markup.ts";
import { artifactTools } from "../src/artifact-tools.ts";
import { artifactHistory, deleteArtifact, readArtifact, saveArtifact } from "../src/data/artifacts.ts";
import { createBot } from "../src/data/bots.ts";
import { setSecret } from "../src/data/secrets.ts";
import { getMessage, getThread, listMessages, postMessage } from "../src/data/threads.ts";
import { ensureDatabase, resetDbReady } from "../src/db/init.ts";
import { ARTIFACTS_VERSION, LATEST_VERSION, runMigrations } from "../src/db/migrations.ts";
import { closeDb } from "../src/db/sqlite.ts";
import { workSteps } from "../src/driver.ts";
import { subscribe } from "../src/events.ts";
import { artifactRoutes } from "../src/routes/artifacts.ts";
import { promptFor } from "../src/responder.ts";
import { baseTools } from "../src/tools.ts";
import { clearWork, recordStep, workFor } from "../src/work.ts";

const original = process.env.GOND_DATA_DIR;
let dir = "";
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "gond-artifact-test-"));
  process.env.GOND_DATA_DIR = dir;
  resetDbReady();
});
afterAll(() => {
  closeDb();
  resetDbReady();
  if (original) process.env.GOND_DATA_DIR = original;
  else delete process.env.GOND_DATA_DIR;
  rmSync(dir, { force: true, recursive: true });
});

function fixture(userId = crypto.randomUUID().toString()) {
  const bot = createBot(botInputSchema.parse({ name: "Scout" }), userId);
  const thread = getThread(bot.threadId)!;
  const scope = { userId, threadId: thread.id };
  function turn(replyTo?: string) {
    const message = postMessage({ threadId: thread.id, author: "you", body: "Show me", answered: true, replyTo });
    const tools = artifactTools({ bot, thread, message });
    const actor = { ...scope, messageId: message.id, botId: bot.id, depth: 0 };
    return { message, actor, call: (name: string, input: Record<string, unknown>) => tools[name].execute(input, crypto.randomUUID()) };
  }
  return { bot, thread, scope, turn };
}

const input = { kind: "markdown", title: "Notes", source: "A test document" };
test("migrates an existing database with messages and cascades artifacts on thread deletion", () => {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  runMigrations(db, ARTIFACTS_VERSION - 1);
  db.exec("INSERT INTO gond_threads (id, kind, created_at, updated_at) VALUES ('t','room','x','x'); INSERT INTO gond_messages (id,thread_id,author,created_at) VALUES ('m','t','you','x')");
  expect(runMigrations(db)).toBe(LATEST_VERSION);
  expect(db.query("SELECT id FROM gond_messages").get()).toEqual({ id: "m" });
  db.exec("INSERT INTO gond_artifacts(id,kind,thread_id,created_at) VALUES ('a','html','t','x'); DELETE FROM gond_threads");
  expect(db.query("SELECT * FROM gond_artifacts").all()).toEqual([]);
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  db.close();
});

test("tool calls publish one card per trigger, pin old versions and resolve quoted revisions", async () => {
  const { turn, scope, bot, thread } = fixture();
  const first = turn();
  const events: string[] = [];
  const stop = subscribe((e) => {
    if (e.topic === "thread" && e.threadId === thread.id) events.push(e.artifactId + ":" + listMessages(thread.id).at(-1)?.artifact?.title);
  });
  const ref = await first.call("create_artifact", input) as ArtifactRef;
  expect(await first.call("create_artifact", input)).toEqual(ref);
  stop();
  expect(events).toEqual([ref.id + ":Notes"]);
  expect(ref.revision).toBe(1);
  expect(JSON.stringify(listMessages(thread.id))).not.toContain(input.source);
  const m = listMessages(thread.id).at(-1)!;
  expect(m.answering).toBe(first.message.id);
  expect(getMessage(m.id)?.artifact).toEqual(ref);
  expect(await first.call("read_artifact", { id: ref.id })).toContain(input.source);
  const second = turn();
  const edit = { id: ref.id, baseRevision: 1, source: "Changed" };
  expect(await second.call("update_artifact", edit)).toMatchObject({ revision: 2 });
  expect(await second.call("update_artifact", edit)).toMatchObject({ revision: 2 });
  await expect(turn().call("update_artifact", edit)).rejects.toThrow("conflict");
  expect(readArtifact(scope, ref.id, 1).source).toBe(input.source);
  expect(readArtifact(scope, ref.id).source).toBe("Changed");
  for (let i = 0; i < 32; i++) postMessage({ threadId: thread.id, author: bot.id, body: "Hello" });
  expect(promptFor(bot, thread, turn(m.id).message, [bot])).toContain(`artifact ${ref.id} revision 1`);
  expect(artifactHistory(scope, ref.id).versions.map((v) => v.revision)).toEqual([2, 1]);
});

test("dashboard tools give safe field paths and accept a corrected create and update in the same turns", async () => {
  const { turn, scope, thread } = fixture();
  const first = turn();
  const create = (panels: unknown[]) => first.call("create_artifact", { kind: "dashboard", title: "Backups", source: JSON.stringify({ panels }) });
  const metric = { type: "metric", title: "Last weekly", value: "December 12" };
  const table = { type: "table", title: "Weekly", columns: ["Job", "Copies", "Check"], rows: [["Vaultwarden", 7, { value: "Passed", status: "success" }]] };
  await expect(create([metric, { ...table, rows: [["B2"]] }])).rejects.toThrow("panels[1].rows[0]");
  await expect(create([{ ...table, rows: [["B2", 3, { value: "Passed", status: "unknown" }]] }])).rejects.toThrow("panels[0].rows[0][2].status");
  await expect(create([{ type: "bar", title: "Copies", labels: ["Weekly"], series: [{ label: "Count", values: ["oops"] }] }])).rejects.toThrow("panels[0].series[0].values[0]");
  await expect(create([{ ...metric, privateKeyToHide: "privateValueToHide" }])).rejects.toThrow(/^invalid_source: panels\[0\] has unsupported fields\. Remove extra keys\.$/);
  await expect(first.call("create_artifact", { ...input, kind: "dashboard", source: "{secret" })).rejects.toThrow("source must be a JSON string");
  expect(listMessages(thread.id)).toHaveLength(1);
  const ref = await create([metric, table]) as ArtifactRef;
  expect(readArtifact(scope, ref.id)).toMatchObject({ data: { panels: [metric, table] } });
  const second = turn();
  const update = (value: string) => second.call("update_artifact", {
    id: ref.id, baseRevision: 1, source: JSON.stringify({ panels: [{ ...metric, value, format: "date" }, table] }),
  });
  await expect(update("2026-02-30")).rejects.toThrow("panels[0].value");
  await expect(update("2026-12-12")).resolves.toMatchObject({ revision: 2 });
  expect(listMessages(thread.id).filter((m) => m.artifact).map((m) => m.answering)).toEqual([first.message.id, second.message.id]);
  setSecret(scope.userId, "KEY", "Vaultwarden");
  expect(() => readArtifact(scope, ref.id)).toThrow("private");
});

test("REST ownership, downloads, restore, conflicts, tombstones and thread isolation", async () => {
  const { turn, scope } = fixture();
  const other = fixture(scope.userId);
  const { id } = saveArtifact({ type: "create", actor: turn().actor, input });
  const app = new Hono<Env>();
  app.use("*", async (c, next) => { c.set("profile", c.req.header("profile") ?? scope.userId); await next(); });
  app.route("/api", artifactRoutes());
  const url = `/api/threads/${scope.threadId}/artifacts/${id}`;
  const restore = { revision: 1, baseRevision: 1, requestId: crypto.randomUUID() };
  const post = { method: "POST", body: JSON.stringify(restore) };
  const del = { method: "DELETE", body: JSON.stringify({ baseRevision: 2 }) };
  for (const [suffix, options] of [["", {}], ["/versions/1", {}], ["/versions/1/download", {}], ["/restore", post], ["", del]] as const) {
    expect((await app.request(url + suffix, { ...options, headers: { profile: "stranger" } })).status).toBe(404);
    expect((await app.request(url.replace(scope.threadId, other.thread.id) + suffix, options)).status).toBe(404);
  }
  expect((await app.request(url, { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
  expect((await app.request(url + "/versions/0")).status).toBe(400);
  const download = await app.request(url + "/versions/1/download");
  expect(download.headers.get("Content-Disposition")).toContain("attachment");
  expect(download.headers.get("Cache-Control")).toContain("no-store");
  expect(download.headers.get("Content-Security-Policy")).toContain("sandbox");
  expect(await download.text()).toBe(input.source);
  for (let i = 0; i < 2; i++) expect((await app.request(url + "/restore", post)).status).toBe(201);
  expect(readArtifact(scope, id)).toMatchObject({ revision: 2, restoredFrom: 1, source: input.source });
  expect((await app.request(url)).status).toBe(200);
  expect(() => deleteArtifact(scope, id, 1)).toThrow("version 2");
  expect((await app.request(url, del)).status).toBe(204);
  expect((await app.request(url + "/versions/2")).status).toBe(410);
  expect(listMessages(scope.threadId).at(-1)?.artifact?.removed).toBe(true);
  expect(ensureDatabase().query("SELECT source FROM gond_artifact_versions WHERE artifact_id = ? AND source IS NOT NULL").all(id)).toEqual([]);
});

test("rejects a profile's secrets on save, read and export, including decoded JSON, without scanning other profiles", async () => {
  const a = fixture();
  const b = fixture();
  const secret = "visitor-only-35128";
  setSecret(a.scope.userId, "KEY", secret);
  const draft = { ...input, source: secret };
  await expect(a.turn().call("create_artifact", draft)).rejects.toThrow("private");
  await expect(a.turn().call("create_artifact", { ...input, title: secret })).rejects.toThrow("private");
  await expect(a.turn().call("create_artifact", { ...input, kind: "dashboard", source: JSON.stringify({ description: secret }).replace("v", "\\u0076") })).rejects.toThrow("private");
  const ref = await b.turn().call("create_artifact", draft) as ArtifactRef;
  expect(readArtifact(b.scope, ref.id).source).toBe(secret);
  setSecret(b.scope.userId, "LOCAL", secret);
  expect(() => readArtifact(b.scope, ref.id)).toThrow("private");
  const app = new Hono<Env>();
  app.use("*", async (c, next) => { c.set("profile", b.scope.userId); await next(); });
  app.route("/api", artifactRoutes());
  const res = await app.request(`/api/threads/${b.scope.threadId}/artifacts/${ref.id}/versions/1/download`);
  expect(res.status).toBe(403);
  expect(await res.text()).not.toContain(secret);
});

test("static markup keeps local styles and geometry and discards script, navigation and resource loading", () => {
  const source = '<meta http-equiv="refresh" content="0;url=https://bad"><style>@import "evil";.hero{color:red;background:url(https://bad)}</style><p onclick="bad()" style="padding:8px;background:image-set(\'bad\')">Hello</p><script>bad()</script><iframe srcdoc="bad"></iframe><img src="bad"><form><input></form>';
  const safe = staticMarkup(source, false);
  expect(safe).toContain("color:red");
  expect(safe).toContain("padding:8px");
  expect(safe).not.toMatch(/bad|evil|onclick|import|img|script|iframe|meta|form|url/i);
  const svg = staticMarkup('<svg onload="bad()"><foreignObject>bad</foreignObject><use href="/bad"/><circle r="8" fill="url(//bad)"/><animate/></svg>', true);
  expect(svg).toContain('r="8"');
  expect(svg).not.toMatch(/bad|onload|use |foreignObject|animate|url/i);
  expect(staticMarkup(svg, true)).toBe(svg);
  expect(() => staticMarkup("<html>bad</html>", true)).toThrow();
});

test("invalid and aborted writes leave no card, and private work results never enter the stream", async () => {
  const { scope, turn } = fixture();
  const { actor, call } = turn();
  await expect(call("create_artifact", { ...input, userId: "other" })).rejects.toThrow();
  await expect(call("create_artifact", { ...input, source: "ü".repeat(9000) })).rejects.toThrow();
  expect(() => saveArtifact({ type: "create", actor: { ...actor, signal: AbortSignal.abort() }, input })).toThrow();
  expect(listMessages(scope.threadId)).toHaveLength(1);
  const seen: string[] = [];
  const stop = subscribe((e) => seen.push(JSON.stringify(e)));
  for (const name of ["read_artifact", "mcp__gond__create_artifact", "update_artifact"]) {
    for (const step of workSteps(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name, id: name, input }] } }))) recordStep(scope.threadId, actor.botId, step);
    recordStep(scope.threadId, actor.botId, { id: name, status: "done", output: input.source });
  }
  stop();
  expect(seen.length).toBeGreaterThan(0);
  expect(seen.join("")).not.toContain(input.source);
  expect(JSON.stringify(workFor(scope.threadId))).not.toContain(input.source);
  clearWork(scope.threadId, actor.botId);
});

test("a native provider can correct a rejected dashboard and read the saved card without leaking source to activity or exports", async () => {
  const { scope, thread, turn, bot } = fixture();
  const { message } = turn();
  const tools = baseTools({
    bot, thread, message, box: null, askBot: async () => "", syncSoul: async () => {},
    isWorking: () => false, stopWork: async () => false,
  });
  const logs: string[] = [];
  const requests: string[] = [];
  const draft = (format: string) => ({ kind: "dashboard", title: "Backups",
    source: JSON.stringify({ panels: [{ type: "metric", title: "Last run", value: "December 12", format }] }),
  });
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      requests.push(await request.text());
      if (requests.length === 4) return Response.json({ choices: [{ message: { content: "Saved." }, finish_reason: "stop" }] });
      const create = requests.length < 3;
      const args = create ? draft(requests.length === 1 ? "date" : "text") : { id: listMessages(thread.id).at(-1)?.artifact?.id };
      const call = { id: "call" + requests.length, function: { name: create ? "create_artifact" : "read_artifact", arguments: JSON.stringify(args) } };
      return Response.json({ choices: [{ message: { tool_calls: [call] }, finish_reason: "tool_calls" }] });
    },
  });
  try {
    const result = await nativeTurn({
      access: { kind: "openai", baseUrl: `http://127.0.0.1:${server.port}`, token: "test" },
      model: "test", instructions: "Make a dashboard", prompt: message.body, tools, maxSteps: 4,
      onLog: (line) => logs.push(line),
      onStep: (step) => recordStep(scope.threadId, bot.id, step),
    });
    expect(result.text).toBe("Saved.");
    expect(requests[0]).toContain("update_artifact");
    expect(JSON.parse(requests[1]).messages.at(-1).content).toContain("invalid_source: panels[0].value");
    expect(JSON.parse(requests[3]).messages.at(-1).content).toContain(draft("text").source);
    expect(logs).toEqual(["Writing…", "Writing…", "Reading…"]);
    expect(JSON.stringify(workFor(thread.id))).not.toContain("December 12");
    const text = chatMarkdown({ id: thread.id, name: bot.name, kind: "bot", members: [] }, listMessages(thread.id), {
      nameOf: (id) => id, redact: (s) => s, fileOf: () => null, chatName: () => null, cardOf: () => null, timeZone: "UTC",
    });
    expect(text).toContain("Backups · dashboard · v1");
    expect(text).not.toContain("December 12");
  } finally {
    clearWork(thread.id, bot.id);
    await server.stop(true);
  }
});

test("new secrets mask chat titles, unreadable credentials fail closed and other profiles keep working", async () => {
  const owner = fixture();
  const other = fixture();
  const title = "Key-78912345";
  const ref = await owner.turn().call("create_artifact", { ...input, title }) as ArtifactRef;
  setSecret(owner.scope.userId, "FIRST", title);
  expect(JSON.stringify(listMessages(owner.thread.id))).not.toContain(title);
  expect(() => artifactHistory(owner.scope, ref.id)).toThrow("private");
  expect(() => readArtifact(owner.scope, ref.id)).toThrow("private");
  ensureDatabase().query("UPDATE gond_secrets SET value = 'broken' WHERE user_id = ?").run(owner.scope.userId);
  expect(() => readArtifact(owner.scope, ref.id)).toThrow("Couldn't check");
  await expect(owner.turn().call("create_artifact", input)).rejects.toThrow("unavailable");
  expect(listMessages(owner.thread.id).find((m) => m.artifact)?.artifact?.title).toBe("Private artifact");
  expect(await other.turn().call("create_artifact", { ...input, title })).toMatchObject({ title });
});

test("rejects an unrelated bot, a second write on a turn and altered stored source", async () => {
  const owner = fixture();
  const stranger = fixture(owner.scope.userId);
  const { message, actor, call } = owner.turn();
  expect(artifactTools({ ...owner, message: { ...message, author: "routine" } })).toEqual({});
  expect(() => saveArtifact({ type: "create", actor: { ...actor, botId: stranger.bot.id }, input })).toThrow("Couldn't find");
  const ref = await call("create_artifact", input) as ArtifactRef;
  await expect(call("create_artifact", { ...input, title: "Another" })).rejects.toThrow("already_saved");
  await expect(stranger.turn().call("read_artifact", { id: ref.id })).rejects.toThrow("missing");
  await expect(stranger.turn().call("update_artifact", { id: ref.id, baseRevision: 1, source: "Changes" })).rejects.toThrow("missing");
  expect(listMessages(owner.thread.id).filter((m) => m.artifact)).toHaveLength(1);
  ensureDatabase().query("UPDATE gond_artifact_versions SET source = 'changed' WHERE artifact_id = ?").run(ref.id);
  expect(() => readArtifact(owner.scope, ref.id)).toThrow("verify");
});

test("a failed version insert rolls back both the card and its artifact", () => {
  const { scope, turn } = fixture();
  const { actor } = turn();
  const db = ensureDatabase();
  db.exec("CREATE TEMP TRIGGER fail_version BEFORE INSERT ON gond_artifact_versions BEGIN SELECT RAISE(ABORT, 'insert failed'); END");
  try {
    expect(() => saveArtifact({ type: "create", actor, input })).toThrow("insert failed");
    expect(listMessages(scope.threadId)).toHaveLength(1);
    expect(db.query("SELECT id FROM gond_artifacts WHERE thread_id = ?").get(scope.threadId)).toBeNull();
  } finally {
    db.exec("DROP TRIGGER fail_version");
  }
});

test("artifact chats without a computer have empty sidebar lists only for the owner", async () => {
  const { scope, bot } = fixture();
  const previous = process.env.GOND_BOX_URL;
  process.env.GOND_BOX_URL = "";
  try {
    const app = new Hono<Env>();
    app.use("*", async (c, next) => { c.set("profile", c.req.header("profile") ?? scope.userId); await next(); });
    app.route("/api", boxRoutes());
    const files = `/api/bots/${bot.id}/files?path=.`;
    expect(await (await app.request("/api/box/desktop")).json()).toEqual({ desktop: { screens: [], drivers: [] } });
    expect(await (await app.request(files)).json()).toEqual({ file: { entries: [] } });
    expect((await app.request(files, { headers: { profile: "other" } })).status).toBe(404);
    expect((await app.request(files + "/secret")).status).toBe(404);
  } finally {
    if (previous === undefined) delete process.env.GOND_BOX_URL;
    else process.env.GOND_BOX_URL = previous;
  }
});

test("ordinary message requests cannot forge a card and the server can disable all new revisions", async () => {
  const { scope, turn, thread, bot } = fixture();
  const first = turn();
  const ref = await first.call("create_artifact", input) as ArtifactRef;
  const app = new Hono<Env>();
  app.use("*", async (c, next) => { c.set("profile", scope.userId); await next(); });
  app.route("/api", threadsRoutes());
  const url = `/api/threads/${thread.id}/messages`;
  expect((await app.request(url, { method: "POST", body: JSON.stringify({ body: "Hi", artifact: ref }) })).status).toBe(400);
  const form = new FormData();
  form.set("body", "Hi");
  form.set("source", "Fake");
  expect((await app.request(url, { method: "POST", body: form })).status).toBe(400);
  const previous = process.env.GOND_ARTIFACT_WRITES;
  process.env.GOND_ARTIFACT_WRITES = "0";
  try {
    expect(Object.keys(artifactTools({ thread, bot, message: first.message }))).toEqual(["read_artifact"]);
    expect(artifactHistory(scope, ref.id).writesEnabled).toBe(false);
    expect(readArtifact(scope, ref.id).source).toBe(input.source);
    await expect(first.call("create_artifact", input)).rejects.toThrow("disabled");
    expect(() => saveArtifact({ type: "restore", actor: scope, id: ref.id, input: { requestId: crypto.randomUUID(), revision: 1, baseRevision: 1 } })).toThrow("disabled");
  } finally {
    if (previous === undefined) delete process.env.GOND_ARTIFACT_WRITES;
    else process.env.GOND_ARTIFACT_WRITES = previous;
  }
});

test("full revisions survive a database reopen and pagination excludes the previous cursor", async () => {
  const { scope, turn } = fixture();
  const { id } = await turn().call("create_artifact", input) as ArtifactRef;
  for (let n = 1; n <= 50; n++) {
    await turn().call("update_artifact", { id, baseRevision: n, source: "Revision " + (n + 1) });
  }
  closeDb();
  resetDbReady();
  const page = artifactHistory(scope, id);
  expect(page.versions).toHaveLength(50);
  expect(page.before).toBe(2);
  expect(artifactHistory(scope, id, page.before!).versions.map((v) => v.revision)).toEqual([1]);
  expect(readArtifact(scope, id).source).toBe("Revision 51");
  expect(readArtifact(scope, id, 1).source).toBe(input.source);
});

function libraryApp(profile: string) {
  const app = new Hono<Env>();
  app.use("*", async (c, next) => { c.set("profile", profile); await next(); });
  app.route("/api", artifactRoutes());
  const request = (suffix = "", init?: RequestInit) => app.request("/api/artifacts" + suffix, init);
  return {
    request,
    list: async (query = "") => (await request(query)).json() as Promise<ArtifactLibrary>,
    remove: (items: unknown[]) => request("/bulk-delete", { method: "POST", body: JSON.stringify({ items }) }),
    retention: (keepDays: number) => request("/retention", { method: "PUT", body: JSON.stringify({ keepDays }) }),
  };
}

test("the profile library searches safe latest titles and filters by chat, age and kind without changing quota totals", async () => {
  const a = fixture();
  const b = fixture(a.scope.userId);
  const foreign = fixture();
  const app = libraryApp(a.scope.userId);
  const first = saveArtifact({ type: "create", actor: a.turn().actor, input });
  const second = saveArtifact({ type: "create", actor: b.turn().actor, input: { kind: "html", title: "Invitation", source: "<p>Hi</p>" } });
  saveArtifact({ type: "create", actor: foreign.turn().actor, input });
  saveArtifact({ type: "update", actor: a.turn().actor, input: { id: first.id, baseRevision: 1, title: "Été 100%", source: "€" } });
  ensureDatabase().query("UPDATE gond_artifact_versions SET created_at = ? WHERE artifact_id = ?").run(new Date(Date.now() - 45 * 86400000).toISOString(), second.id);
  const page = await app.list("?limit=1");
  expect(page.total).toBe(2);
  expect(page.usage).toEqual({ artifacts: 2, chats: 2, quota: ARTIFACT_QUOTA, bytes: Buffer.byteLength(input.source + "€<p>Hi</p>") });
  expect(page.items).toHaveLength(1);
  expect(page.items[0]).toMatchObject({ id: first.id, revision: 2, chat: a.bot.name, threadId: a.thread.id, bytes: Buffer.byteLength(input.source + "€") });
  expect(page.items[0]).not.toHaveProperty("source");
  expect((await app.list("?offset=1")).items[0].id).toBe(second.id);
  expect((await app.list("?q=Notes")).total).toBe(0);
  expect((await app.list("?q=ÉTÉ%20100%25&kind=markdown&threadId=" + a.thread.id)).total).toBe(1);
  expect((await app.list("?age=30&kind=html")).items.map((row) => row.id)).toEqual([second.id]);
  expect((await app.list("?age=60")).total).toBe(0);
  expect((await app.list("?threadId=" + b.thread.id)).usage).toEqual(page.usage);
  expect((await app.request("?threadId=" + foreign.thread.id)).status).toBe(404);
  for (const query of ["?kind=script", "?age=0", "?limit=51", "?userId=someone"]) expect((await app.request(query)).status).toBe(400);
  expect((await app.request()).headers.get("cache-control")).toContain("no-store");
  expect((await app.request("", { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
  setSecret(a.scope.userId, "PRIVATE", "Invitation");
  expect((await app.list("?q=Invitation")).total).toBe(0);
  expect(JSON.stringify(await app.list())).not.toContain("Invitation");
});

test("bulk removal is atomic across chats, rejects stale and foreign items and keeps messages", async () => {
  const a = fixture();
  const b = fixture(a.scope.userId);
  const foreign = fixture();
  const app = libraryApp(a.scope.userId);
  const [one, two, other] = [a, b, foreign].map((chat) => ({
    threadId: chat.thread.id, id: saveArtifact({ type: "create", actor: chat.turn().actor, input }).id, baseRevision: 1,
  }));
  saveArtifact({ type: "update", actor: b.turn().actor, input: { id: two.id, baseRevision: 1, source: "Edited" } });
  const before = listMessages(b.thread.id).map((m) => m.body);
  expect((await app.remove([])).status).toBe(400);
  expect((await app.remove([one, one])).status).toBe(400);
  expect((await app.remove([one, other])).status).toBe(404);
  expect((await app.remove([one, { ...other, threadId: a.thread.id }])).status).toBe(404);
  expect((await app.remove([one, two])).status).toBe(409);
  expect(readArtifact(a.scope, one.id).source).toBe(input.source);
  expect((await app.remove([one, { ...two, baseRevision: 2 }])).status).toBe(204);
  expect((await app.list()).usage).toMatchObject({ artifacts: 0, bytes: 0, chats: 0 });
  expect(listMessages(b.thread.id).map((m) => m.body)).toEqual(before);
  expect(listMessages(b.thread.id).filter((m) => m.artifact?.removed)).toHaveLength(2);
  expect(readArtifact(foreign.scope, other.id).source).toBe(input.source);
});

test("daily worker prunes by latest revision only for opted-in profiles, even with server retention off", async () => {
  const a = fixture();
  const b = fixture();
  const app = libraryApp(a.scope.userId);
  const other = libraryApp(b.scope.userId);
  expect(await (await app.request("/retention")).json()).toEqual({ keepDays: 0 });
  expect((await app.retention(10)).status).toBe(400);
  for (const days of [90, 60, 0, 30]) expect((await app.retention(days)).status).toBe(200);
  expect((await other.list()).keepDays).toBe(0);
  const at = new Date();
  const old = new Date(at.getTime() - 30 * 86400000).toISOString();
  const [expired, recent, exempt] = [a, a, b].map((chat) => {
    const { id } = saveArtifact({ type: "create", actor: chat.turn().actor, input });
    ensureDatabase().query("UPDATE gond_artifact_versions SET created_at = ? WHERE artifact_id = ?").run(old, id);
    return id;
  });
  saveArtifact({ type: "update", actor: a.turn().actor, input: { id: recent, baseRevision: 1, source: "Keep" } });
  closeDb();
  resetDbReady();
  expect((await app.list()).keepDays).toBe(30);
  const changed: string[] = [];
  const stop = subscribe((e) => { if (e.topic === "thread" && e.cleared) changed.push(e.threadId); });
  try {
    expect(await pruneDatabase(at)).toMatchObject({ artifacts: 1, freedBytes: Buffer.byteLength(input.source) });
    expect(await pruneDatabase(at)).toMatchObject({ artifacts: 0, freedBytes: 0 });
  } finally { stop(); }
  expect(changed).toEqual([a.thread.id]);
  expect(() => readArtifact(a.scope, expired)).toThrow("removed");
  expect(readArtifact(a.scope, recent, 1).source).toBe(input.source);
  expect(readArtifact(b.scope, exempt).source).toBe(input.source);
  expect((await app.retention(0)).status).toBe(200);
  expect((await pruneDatabase(new Date(at.getTime() + 91 * 86400000))).artifacts).toBe(0);
});
