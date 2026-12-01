import { securitySettingsPatchSchema } from "@gond/shared";
import { Hono } from "hono";
import { userId } from "../access.ts";
import type { Env } from "../app.ts";
import { clearSecurityEvents, getSecuritySettings, listSecurityEvents, updateSecuritySettings } from "../data/security.ts";
import { readBody } from "./body.ts";

export function securityRoutes() {
  const app = new Hono<Env>();

  app.get("/security", (c) => c.json({ settings: getSecuritySettings(userId(c)) }));

  app.patch("/security", async (c) => {
    const body = await readBody(c);
    const parsed = securitySettingsPatchSchema.safeParse(body);
    if (!parsed.success) {
      const hostIssue = parsed.error.issues.some((issue) => issue.path[0] === "allowPrivateNetworkHosts");
      return c.json({ error: hostIssue ? "Enter valid hostnames, IP addresses, or CIDR ranges." : "Those security settings aren't valid." }, 400);
    }
    return c.json({ settings: updateSecuritySettings(userId(c), parsed.data) });
  });

  app.get("/security/events", (c) => {
    const rawLimit = Number(c.req.query("limit"));
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 500) : 100;
    return c.json({ events: listSecurityEvents(userId(c), limit) });
  });

  app.delete("/security/events", (c) => {
    clearSecurityEvents(userId(c));
    return c.body(null, 204);
  });

  return app;
}
