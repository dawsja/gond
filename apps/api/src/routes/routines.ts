import { isDay, previewSchedule, routineCreateSchema, routinePatchSchema } from "@gond/shared";
import { Hono } from "hono";
import { ownBot, userId } from "../access.ts";
import type { Env } from "../app.ts";
import { triggerType, triggerTypes } from "../composio.ts";
import { listBots } from "../data/bots.ts";
import { userTimezone } from "../data/prefs.ts";
import { createRoutine, deleteRoutine, getRoutine, listRoutines, profileRoutines, routineHistory, runRoutineNow, updateRoutine } from "../data/routines.ts";
import { getConnection } from "../data/settings.ts";
import { getSkill } from "../data/skills.ts";
import { armRoutine, disarmRoutine } from "../triggers.ts";
import { readBody } from "./body.ts";

export function routinesRoutes() {
  const app = new Hono<Env>();

  app.get("/routines", (c) => {
    const me = userId(c);
    const timezone = userTimezone(me);
    const wanted = c.req.query("bot") || undefined;
    if (wanted) return ownBot(c, wanted) ? c.json({ routines: listRoutines(wanted), timezone }) : c.json({ error: "Couldn't find that bot" }, 404);
    return c.json({ routines: profileRoutines(me), bots: listBots({ includeHidden: true, userId: me }), timezone });
  });

  const ownRoutine = (c: Parameters<typeof ownBot>[0], id: string) => {
    const routine = getRoutine(id);
    const bot = routine && ownBot(c, routine.botId);
    return routine && bot ? { routine, bot } : null;
  };

  app.get("/connections/:toolkit/triggers", async (c) => {
    const me = userId(c);
    const toolkit = c.req.param("toolkit");
    if (getConnection(me, toolkit)?.status !== "active") return c.json({ error: "Connect this app in Settings → Apps first." }, 404);
    try {
      const types = await triggerTypes(me, toolkit);
      return c.json({ events: types.filter((t) => t.toolkit === toolkit).map(({ slug, name, description, config }) => ({ slug, name, description, config })) });
    } catch {
      return c.json({ error: "Couldn't load this app's events. Try again." }, 502);
    }
  });

  app.post("/bots/:id/routines", async (c) => {
    const parsed = routineCreateSchema.safeParse(await readBody(c));
    const bot = ownBot(c, c.req.param("id"));
    if (!bot) return c.json({ error: "Couldn't find that bot" }, 404);
    if (bot.hidden) return c.json({ error: "Show this bot before adding a routine." }, 409);
    if (!parsed.success) return c.json({ error: "Check the routine's name, instructions and when it should run." }, 400);
    const me = userId(c);
    const timezone = userTimezone(me);
    const input = parsed.data;
    if (input.skillId && !getSkill(input.skillId, me)) return c.json({ error: "Choose a skill from your library." }, 400);
    if ("cron" in input) {
      if (input.once && input.watch) return c.json({ error: "A one-time reminder can't watch for changes." }, 400);
      if (!previewSchedule(input.cron, timezone)) return c.json({ error: "Choose a valid schedule with a future run." }, 400);
      return c.json({ routine: createRoutine(bot.id, { ...input, timezone }) }, 201);
    }

    const { toolkit, slug, config } = input.trigger;
    if (getConnection(me, toolkit)?.status !== "active") return c.json({ error: "Connect this app in Settings → Apps first." }, 400);
    const type = await triggerType(me, slug).catch(() => null);
    if (!type || type.toolkit !== toolkit || type.slug !== slug) return c.json({ error: "Choose an available event for this app." }, 400);
    const owner = ownBot(c, bot.id);
    if (!owner) return c.json({ error: "Couldn't find that bot" }, 404);
    if (owner.hidden || getConnection(me, toolkit)?.status !== "active" || (input.skillId && !getSkill(input.skillId, me))) {
      return c.json({ error: "The bot, app or skill is no longer available. Check your choices and try again." }, 409);
    }
    const trigger = { toolkit, slug, name: type.name, config };
    const routine = createRoutine(bot.id, { ...input, timezone, cron: "", trigger, enabled: false });
    if (!input.enabled) return c.json({ routine }, 201);
    if (await armRoutine(me, routine)) {
      deleteRoutine(routine.id);
      return c.json({ error: "Couldn't start listening for this event. Check the app and its event settings." }, 502);
    }
    return c.json({ routine: updateRoutine(routine.id, { enabled: true }) }, 201);
  });

  app.delete("/routines/:id", async (c) => {
    const owned = ownRoutine(c, c.req.param("id"));
    if (!owned) return c.json({ error: "Couldn't find that routine" }, 404);
    if (owned.routine.trigger) await disarmRoutine(userId(c), owned.routine.id);
    deleteRoutine(owned.routine.id);
    return c.body(null, 204);
  });

  app.get("/routines/:id/runs", (c) => {
    const owned = ownRoutine(c, c.req.param("id"));
    if (!owned) return c.json({ error: "Couldn't find that routine" }, 404);
    const { before, day, failed } = c.req.query();
    if ((day !== undefined && !isDay(day)) || (before !== undefined && !/^[\w-]{1,64}$/.test(before)) || (failed !== undefined && failed !== "1")) {
      return c.json({ error: "Check the history filters and try again." }, 400);
    }
    return c.json(routineHistory(owned.routine, owned.bot.threadId, { before, day, failed: failed === "1" }));
  });

  app.post("/routines/:id/run", (c) => {
    const owned = ownRoutine(c, c.req.param("id"));
    if (!owned) return c.json({ error: "Couldn't find that routine" }, 404);
    if (owned.bot.hidden) return c.json({ error: "Show this bot before running its routine." }, 409);
    if (!runRoutineNow(owned.routine, owned.bot.threadId)) {
      return c.json({ error: "This routine is already queued, running or waiting for your approval." }, 409);
    }
    return c.json({ queued: true }, 202);
  });

  app.patch("/routines/:id", async (c) => {
    const body = await readBody(c);
    const current = ownRoutine(c, c.req.param("id"))?.routine;
    if (!current) return c.json({ error: "Couldn't find that routine" }, 404);
    const parsed = routinePatchSchema.safeParse(body);
    if (!parsed.success) return c.json({ error: "Check the routine's name, instructions and schedule, then try again." }, 400);
    const patch = parsed.data;
    if (patch.skillId && !getSkill(patch.skillId, userId(c))) return c.json({ error: "Choose a skill from your library." }, 400);
    if (current.once && patch.watch) return c.json({ error: "A one-time reminder can't watch for changes." }, 400);
    if (patch.cron !== undefined) {
      if (current.trigger) return c.json({ error: "This routine starts with an app event and can't take a schedule." }, 400);
      if (!previewSchedule(patch.cron, current.timezone)) return c.json({ error: "Choose a valid schedule with a future run." }, 400);
    }
    if (current.trigger && patch.enabled && !current.enabled && (await armRoutine(userId(c), current))) {
      return c.json({ error: `Couldn't turn it on. Check that ${current.trigger.toolkit} is still connected in Settings → Apps, then try again.` }, 502);
    }
    if (current.trigger && patch.enabled === false) await disarmRoutine(userId(c), current.id);
    return c.json({ routine: updateRoutine(current.id, patch) });
  });

  return app;
}
