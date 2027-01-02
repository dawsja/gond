import { BOT_TEMPLATES, CATALOG_PAGE_SIZE, ENGINE_ACCESS, ENGINES, MODEL_ID_PATTERN, PROVIDER_KINDS, type CatalogPage, type Engine, type EngineAccess, type EngineSettings, type ProviderKind } from "@gond/shared";
import { Hono } from "hono";
import { admin, userId } from "../access.ts";
import type { Env } from "../app.ts";
import { pageOf, searchIndex, settingsIndex } from "../catalog.ts";
import { fokusStatus } from "../fokus.ts";
import { catalogEntry, catalogIndex } from "../composio.ts";
import { getAi, updateAi } from "../data/ai.ts";
import { getProvider } from "../data/providers.ts";
import { setUserTimezone } from "../data/prefs.ts";
import { getSettings, listConnections, updateSettings } from "../data/settings.ts";
import { boxStatus, forgetEngineChecks } from "../status.ts";
import { addFromTemplate, templateById } from "../templates.ts";
import { readBody } from "./body.ts";

export function settingsRoutes() {
  const app = new Hono<Env>();

  app.get("/settings", (c) => {
    const settings = getSettings();

    return c.json({ settings: admin(c) ? settings : { ...settings, onboarding: { done: true, templates: [] } } });
  });

  app.get("/ai", (c) => c.json({ ai: getAi(userId(c)) }));

  app.patch("/ai", async (c) => {
    const body = await readBody(c);
    const patch: Parameters<typeof updateAi>[1] = {};
    if (body.engine !== undefined) {
      if (!(ENGINES as readonly string[]).includes(String(body.engine))) return c.json({ error: "Pick Claude Code, Codex, Grok or an API key" }, 400);
      patch.engine = body.engine as Engine;
    }
    if (body.enabled !== undefined) {
      if (!Array.isArray(body.enabled) || !body.enabled.length) return c.json({ error: "Turn on at least one engine" }, 400);
      const enabled = body.enabled.map(String);
      if (enabled.some((engine) => !(ENGINES as readonly string[]).includes(engine))) return c.json({ error: "Pick from Claude Code, Codex, Grok and an API key" }, 400);
      patch.enabled = enabled as Engine[];
    }
    if (body.engines !== undefined) {
      if (!body.engines || typeof body.engines !== "object") return c.json({ error: "Those engine settings aren't valid" }, 400);
      const current = getAi(userId(c)).engines;
      const engines: Partial<Record<Engine, EngineSettings>> = {};
      for (const [name, value] of Object.entries(body.engines)) {
        if (!(ENGINES as readonly string[]).includes(name)) return c.json({ error: `No engine called ${name}` }, 400);
        const given = (value ?? {}) as { access?: unknown; model?: unknown; provider?: unknown };
        const next = { ...current[name as Engine] };
        if (given.access !== undefined) {
          if (!(ENGINE_ACCESS as readonly string[]).includes(String(given.access))) return c.json({ error: "Run it on a plan or an API key" }, 400);
          if (name === "codex" && given.access !== "plan") return c.json({ error: "Sign in to Codex with your ChatGPT plan" }, 400);
          next.access = given.access as EngineAccess;
          if (name === "claude" && next.access === "api" && !getProvider(userId(c), "anthropic")) return c.json({ error: "Add an Anthropic-compatible key first, then run Claude Code on it" }, 400);
        }
        if (given.model !== undefined) {
          const model = String(given.model).trim();
          if (!MODEL_ID_PATTERN.test(model)) return c.json({ error: "A model id is letters, digits and . _ : / -, up to 120 characters, and may end in [1m]" }, 400);
          next.model = model;
        }
        if (given.provider !== undefined) {
          if (given.provider !== null && !(PROVIDER_KINDS as readonly string[]).includes(String(given.provider))) return c.json({ error: "Couldn't find that API" }, 400);
          next.provider = given.provider === null ? null : (String(given.provider) as ProviderKind);
        }
        engines[name as Engine] = next;
      }
      patch.engines = engines;
    }
    return c.json({ ai: updateAi(userId(c), patch) });
  });

  app.get("/status", async (c) => {
    if (c.req.query("fresh") === "1") forgetEngineChecks(userId(c));
    return c.json({ status: await boxStatus(userId(c), { fresh: c.req.query("fresh") === "1", admin: admin(c) }) });
  });

  app.get("/catalog", async (c) => {
    const user = userId(c);
    const index = settingsIndex(await catalogIndex(user));
    const fokus = fokusStatus(user);
    const query = (c.req.query("q") ?? "").trim().slice(0, 64);
    const taken = new Set(query ? [] : listConnections(user).map((connection) => connection.toolkit));
    if (fokus.connected && !query) taken.add("fokus");
    const found = searchIndex(index, query).filter((app) => !taken.has(app.toolkit));
    const per = Math.min(Math.max(Number(c.req.query("per")) || CATALOG_PAGE_SIZE, 1), 100);
    const slice = pageOf(found, Number(c.req.query("page")) || 1, per);
    return c.json({ apps: slice.items, total: slice.total, page: slice.page, pages: slice.pages, fokus } satisfies CatalogPage);
  });

  app.get("/catalog/:toolkit", async (c) => {
    const entry = await catalogEntry(userId(c), c.req.param("toolkit"));
    return entry ? c.json({ app: entry }) : c.json({ error: "Couldn't find that app" }, 404);
  });

  app.post("/onboarding/complete", async (c) => {
    if (getSettings().onboarding.done) return c.json({ error: "Setup is already done" }, 409);
    const body = await readBody(c);

    const picked = Array.isArray(body.templates) ? body.templates.map(String) : [];
    const templates = BOT_TEMPLATES.filter((t) => picked.includes(t.id)).map((t) => t.id);
    const created = [];
    for (const id of templates) {
      const template = templateById(id);
      if (!template) continue;
      created.push(await addFromTemplate(template, userId(c)));
    }
    if (typeof body.timezone === "string") setUserTimezone(userId(c), body.timezone);
    const settings = updateSettings({
      ...(typeof body.timezone === "string" ? { timezone: body.timezone.slice(0, 64) } : {}),
      onboarding: { done: true, templates },
    });
    return c.json({ settings, bots: created });
  });

  return app;
}
