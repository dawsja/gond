import { previewSchedule, routinePatchSchema } from "@gond/shared";
import { Hono } from "hono";
import { ownBot, userId } from "../access.ts";
import type { Env } from "../app.ts";
import { listBots } from "../data/bots.ts";
import { getRoutine, listRoutines, updateRoutine } from "../data/routines.ts";
import { getSkill } from "../data/skills.ts";
import { armRoutine, disarmRoutine } from "../triggers.ts";
import { readBody } from "./body.ts";

export function routinesRoutes() {
  const app = new Hono<Env>();

  app.get("/routines", (c) => {
    const wanted = c.req.query("bot") || undefined;
    if (wanted) return ownBot(c, wanted) ? c.json({ routines: listRoutines(wanted) }) : c.json({ error: "Couldn't find that bot" }, 404);
    const mine = new Set(listBots({ includeHidden: true, userId: userId(c) }).map((b) => b.id));
    return c.json({ routines: listRoutines().filter((r) => mine.has(r.botId)) });
  });

  const ownRoutine = (c: Parameters<typeof ownBot>[0], id: string) => {
    const routine = getRoutine(id);
    return routine && ownBot(c, routine.botId) ? routine : null;
  };

  app.patch("/routines/:id", async (c) => {
    const body = await readBody(c);
    const current = ownRoutine(c, c.req.param("id"));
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
