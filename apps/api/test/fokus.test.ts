import { expect, test } from "bun:test";
import { CURATED_TOOLKITS, type CatalogPage } from "@gond/shared";
import { Hono } from "hono";
import type { Env } from "../src/app.ts";
import { settingsRoutes } from "../src/routes/settings.ts";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBot, updateBot } from "../src/data/bots.ts";
import { createMcpServer } from "../src/data/mcp.ts";
import { closeDb } from "../src/db/sqlite.ts";
import { disconnectFokus, finishFokus, fokusStatus, setFokusWakes, startFokus, syncFokus } from "../src/fokus.ts";
import { claimPendingMessages, listMessages, markAnswered, postMessage } from "../src/data/threads.ts";
import { boxMcpServers, mcpServersFor } from "../src/mcp.ts";
import { forwardMcp } from "../src/mcp-client.ts";

test("Fokus keeps OAuth in the API and attaches only the active employee's tools", async () => {
  const original = process.env.GOND_DATA_DIR;
  const originalUrl = process.env.APP_URL;
  const dir = mkdtempSync(join(tmpdir(), "gond-employees-"));
  process.env.GOND_DATA_DIR = dir;
  process.env.APP_URL = "http://localhost:3000";
  const user = randomUUID();
  const grantId = randomUUID();
  const wake = { id: randomUUID(), ticket: randomUUID(), role: "Agent", reason: "manual", grantId, approval: randomUUID(), decision: "approved" };
  let receipts: string[] = [];
  let approved = false;
  let roster: { id: string; name: string }[] = [];
  const token = "gond_" + "a".repeat(43);
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      switch (new URL(req.url).pathname) {
        case "/api/auth/oauth2/register": return Response.json({ client_id: "test" });
        case "/api/auth/oauth2/token": return Response.json({ access_token: "directory", refresh_token: "private", expires_in: 900 });
        case "/api/gond/sync": {
          if (req.headers.get("authorization") !== "Bearer directory") return new Response(null, { status: 401 });
          const payload = (await req.json()) as { bots: typeof roster; receipts: string[] };
          roster = payload.bots;
          receipts = payload.receipts;
          const delivery = { ...wake, bot: roster[0]?.id ?? "missing", text: "Do not copy free text" };
          return Response.json({
            credentials: approved ? [{ id: roster[0]?.id, grantId, token, role: "Agent" }] : [], needAvatars: [],
            wakes: [{ ...delivery, id: randomUUID(), grantId: randomUUID() }, delivery, delivery],
          });
        }
        case "/api/gond/disconnect": return Response.json({ ok: true });
        case "/mcp": return Response.json({ auth: req.headers.get("authorization") === "Bearer " + token });
        default: return new Response(null, { status: 404 });
      }
    },
  });
  try {
    const app = new Hono<Env>();
    app.use("*", async (c, next) => {
      c.set("profile", c.req.header("profile") ?? user);
      await next();
    });
    app.route("/", settingsRoutes());
    const catalog = async (query = "", profile: string = user): Promise<CatalogPage> => {
      const response = await app.request("/catalog?" + query, { headers: { profile } });
      expect(response.ok).toBe(true);
      return response.json();
    };
    expect(CURATED_TOOLKITS.has("fokus")).toBe(false);
    const all = await catalog("per=100");
    const found = await catalog("q=FokUs");
    expect(found.apps.map((a) => a.toolkit)).toEqual(["fokus"]);
    expect(found.fokus.connected).toBe(false);
    const at = all.apps.findIndex((a) => a.toolkit === "fokus");
    expect((await catalog("per=1&page=" + (at + 1))).apps).toEqual(found.apps);
    const origin = server.url.origin;
    const input = { name: "Robin", title: "Project manager", description: "Never sync this", shape: "triangle", color: "#2277CC", approval: "ask", notify: true } as const;
    const bot = createBot(input, user);
    createBot(input, "another-profile");
    createMcpServer({ name: "old", transport: "http", url: origin + "/mcp", enabled: true, headers: {}, env: {}, args: [] }, user);
    await expect(startFokus(user, "http://example.org")).rejects.toThrow();
    const login = new URL(await startFokus(user, origin));
    expect(login.searchParams.get("scope")).toBe("fokus.gond offline_access");
    const state = login.searchParams.get("state")!;
    await expect(finishFokus("another-profile", state, "code")).rejects.toThrow();
    await finishFokus(user, state, "code");
    await expect(finishFokus(user, state, "code")).rejects.toThrow();
    expect(roster.map((r) => r.id)).toEqual([bot.id]);
    expect(JSON.stringify(roster)).not.toContain(input.description);
    expect(mcpServersFor(bot)).toHaveLength(0);
    approved = true;
    await syncFokus(user);
    const linked = await catalog("per=100");
    expect(linked.total).toBe(all.total - 1);
    expect(linked.apps.some((a) => a.toolkit === "fokus")).toBe(false);
    expect(linked.fokus).toMatchObject({ connected: true, approved: 1, url: origin });
    expect(JSON.stringify(linked)).not.toContain(token);
    expect((await catalog("q=fokus", "another-profile")).fokus.connected).toBe(false);
    const employee = mcpServersFor(bot)[0]!;
    expect(employee.name).toBe("fokus");
    expect(mcpServersFor({ ...bot, userId: "another-profile" })).toHaveLength(0);
    const box = boxMcpServers(bot);
    expect(JSON.stringify([box, employee, fokusStatus(user)])).not.toContain(token);
    expect(JSON.stringify(box)).not.toContain("directory");
    await syncFokus(user);
    expect(boxMcpServers(bot)).toEqual(box);
    const call = (suffix = "") => forwardMcp(employee, { method: "POST", headers: new Headers(), body: "{}", suffix, search: "" });
    expect(await (await call()).json()).toEqual({ auth: true });
    expect((await call("/elsewhere")).status).toBe(403);
    const pending = () => claimPendingMessages("test", (owner) => owner === user ? 10 : 0);
    expect(pending()).toHaveLength(0);
    expect(await setFokusWakes(user, true, "https://other.example")).toBe(false);
    const busy = postMessage({ threadId: bot.threadId, author: "you", body: "Already working" });
    expect(await setFokusWakes(user, true, origin)).toBe(true);
    expect(pending().map((message) => message.id)).toEqual([busy.id]);
    markAnswered(busy.id);
    await syncFokus(user);
    const messages = pending();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ threadId: bot.threadId, kind: "prompt", author: "system" });
    expect(messages[0]!.body).toContain(wake.ticket);
    expect(messages[0]!.body).toContain(wake.approval);
    expect(messages[0]!.body).toContain("approval_resume");
    expect(messages[0]!.body).toContain("resume.execute");
    expect(messages[0]!.body).not.toContain("Do not copy free text");
    markAnswered(messages[0]!.id);
    await syncFokus(user);
    expect(receipts).toEqual([wake.id]);
    expect(pending()).toHaveLength(0);
    wake.id = randomUUID();
    wake.decision = "denied";
    await syncFokus(user);
    const revision = listMessages(bot.threadId).find((message) => message.body.includes("Revision only"));
    expect(revision?.body).toContain(wake.approval);
    expect(revision?.body).not.toContain("approval_resume");
    await setFokusWakes(user, false, origin);
    expect(pending()).toHaveLength(0);
    expect(fokusStatus(user).wakes).toBe(false);
    updateBot(bot.id, { hidden: true });
    expect(boxMcpServers(bot)).toHaveLength(0);
    expect((await call()).status).toBe(403);
    approved = false;
    await syncFokus(user);
    expect(roster).toHaveLength(0);
    expect(await disconnectFokus(user)).toBe(true);
    expect((await catalog("per=100")).apps).toEqual(all.apps);
    expect(mcpServersFor(bot)).toHaveLength(0);
  } finally {
    await server.stop(true);
    closeDb();
    if (original) process.env.GOND_DATA_DIR = original;
    else delete process.env.GOND_DATA_DIR;
    if (originalUrl) process.env.APP_URL = originalUrl;
    else delete process.env.APP_URL;
    rmSync(dir, { recursive: true, force: true });
  }
});
