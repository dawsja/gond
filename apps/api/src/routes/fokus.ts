import { Hono } from "hono";
import { userId } from "../access.ts";
import type { Env } from "../app.ts";
import { disconnectFokus, finishFokus, fokusStatus, setFokusWakes, startFokus, syncFokus } from "../fokus.ts";
import { readBody } from "./body.ts";

export function fokusRoutes() {
  const app = new Hono<Env>();
  app.get("/fokus", (c) => c.json(fokusStatus(userId(c))));
  app.post("/fokus/connect", async (c) => {
    const body = await readBody(c);
    try {
      return c.json({ url: await startFokus(userId(c), String(body.url)) });
    } catch {
      return c.json({ error: "Couldn't connect. Enter the HTTPS address of your Fokus dashboard and check that both apps are up to date." }, 400);
    }
  });
  app.get("/fokus/callback", async (c) => {
    try {
      await finishFokus(userId(c), c.req.query("state") ?? "", c.req.query("code") ?? "");
      return c.redirect("/app/settings/apps?fokus=connected");
    } catch {
      return c.redirect("/app/settings/apps?fokus=failed");
    }
  });
  app.post("/fokus/sync", async (c) => {
    await syncFokus(userId(c));
    return c.json(fokusStatus(userId(c)));
  });
  app.post("/fokus/wakes", async (c) => {
    const { enabled, url } = await readBody(c);
    const user = userId(c);
    if (typeof enabled !== "boolean" || typeof url !== "string" || !(await setFokusWakes(user, enabled, url))) {
      return c.json({ error: "Check the Fokus connection and try again." }, 400);
    }
    return c.json(fokusStatus(user));
  });
  app.post("/fokus/disconnect", async (c) => c.json({ confirmed: await disconnectFokus(userId(c)) }));
  return app;
}
