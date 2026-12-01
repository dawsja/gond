import { isAccent, isEmojiLevel, isReplyStyle } from "@gond/shared";
import { Hono } from "hono";
import type { Session } from "./auth.ts";
import { personId, requireAdmin, userId } from "./access.ts";
import { countAccounts, getAuth, getSession, isSameOrigin, registerAccount } from "./auth.ts";
import { AVATAR_MAX_BYTES, clearAvatar, getAvatar, getUser, setAvatar } from "./data/users.ts";
import { setUserAccent, setUserTalk, userTalk } from "./data/prefs.ts";
import { activeProfile } from "./data/profiles.ts";
import { approvalsRoutes } from "./routes/approvals.ts";
import { botsRoutes } from "./routes/bots.ts";
import { boxRoutes } from "./routes/box.ts";
import { connectionsRoutes } from "./routes/connections.ts";
import { eventsRoutes } from "./routes/events.ts";
import { exportsRoutes } from "./routes/exports.ts";
import { teachingsRoutes } from "./routes/teachings.ts";
import { llmProxyRoutes, providerRoutes } from "./routes/llm.ts";
import { mcpHandBack, mcpProxyRoutes, mcpRoutes } from "./routes/mcp.ts";
import { mobileSignInRoutes } from "./routes/mobile-sign-in.ts";
import { checkInsRoutes } from "./routes/check-ins.ts";
import { profilesRoutes } from "./routes/profiles.ts";
import { signInsRoutes } from "./routes/sign-ins.ts";
import { pushAnswerRoutes, pushRoutes } from "./routes/push.ts";
import { secretsRoutes } from "./routes/secrets.ts";
import { detailsRoutes } from "./routes/details.ts";
import { skillsRoutes } from "./routes/skills.ts";
import { routinesRoutes } from "./routes/routines.ts";
import { settingsRoutes } from "./routes/settings.ts";
import { threadsRoutes } from "./routes/threads.ts";
import { authConfig, usersRoutes } from "./routes/users.ts";
import { releaseRoutes } from "./routes/release.ts";
import { serverRoutes } from "./routes/server.ts";
import { usageRoutes } from "./routes/usage.ts";
import { readBody } from "./routes/body.ts";
import { securityRoutes } from "./routes/security.ts";
import { shoppingRoutes } from "./routes/shopping.ts";

export type Env = { Variables: { session: Session; profile?: string } };

const BINARY_CONTENT_TYPE = /^(?:multipart\/|application\/octet-stream|image\/|audio\/|video\/|application\/pdf|application\/zip|application\/vnd\.)/i;

function containsNullByte(value: unknown): boolean {
  const pending: unknown[] = [value];
  while (pending.length) {
    const current = pending.pop();
    if (typeof current === "string") {
      if (current.includes("\0")) return true;
    } else if (Array.isArray(current)) {
      for (const item of current) pending.push(item);
    } else if (current && typeof current === "object" && !ArrayBuffer.isView(current)) {
      for (const [key, item] of Object.entries(current)) {
        pending.push(key, item);
      }
    }
  }
  return false;
}

function hasUrlNullByte(rawUrl: string): boolean {
  if (rawUrl.includes("\0") || /%00/i.test(rawUrl)) return true;
  try {
    const parsed = new URL(rawUrl);
    if (decodeURIComponent(parsed.pathname).includes("\0")) return true;
    for (const [key, value] of parsed.searchParams.entries()) {
      if (key.includes("\0") || value.includes("\0")) return true;
    }
  } catch {
    return false;
  }
  return false;
}

export function createApp() {
  const app = new Hono<Env>();

  app.use("*", async (c, next) => {
    if (hasUrlNullByte(c.req.url)) return c.json({ error: "That request couldn't be read." }, 400);
    const method = c.req.method.toUpperCase();
    const contentType = (c.req.header("content-type") ?? "").trim();
    if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS" && !BINARY_CONTENT_TYPE.test(contentType)) {
      const raw = await c.req.raw.clone().text().catch(() => "");
      if (raw.includes("\0") || (contentType.includes("application/x-www-form-urlencoded") && /%00/i.test(raw))) {
        return c.json({ error: "That request couldn't be read." }, 400);
      }
      if (/\\u0000/i.test(raw)) {
        try {
          if (containsNullByte(JSON.parse(raw))) return c.json({ error: "That request couldn't be read." }, 400);
        } catch {
        }
      }
    }
    await next();
  });

  app.get("/api/health", (c) => c.json({ ok: true }));

  app.on(["GET", "POST"], "/api/auth/*", async (c) => {
    // Better Auth checks the origin only when a session cookie is present, so another site could sign
    // the browser in to an account of its own. A provider's callback may be a form post from its site.
    if (!c.req.path.includes("/callback/") && !isSameOrigin(c.req.raw)) return c.json({ error: "Cross-site request blocked" }, 403);
    const auth = await getAuth();
    return auth.handler(c.req.raw);
  });

  app.get("/api/account", async (c) => c.json({ accounts: await countAccounts() }));

  app.get("/api/auth-config", async (c) => c.json(authConfig((await countAccounts()) > 0)));

  app.post("/api/register", async (c) => {
    if (!isSameOrigin(c.req.raw)) return c.json({ error: "Cross-site request blocked" }, 403);
    const body = await readBody(c);
    if (body.password !== body.confirm) return c.json({ error: "The passwords don't match." }, 400);
    const result = await registerAccount({ token: String(body.token ?? ""), username: String(body.username ?? ""), password: String(body.password ?? "") }, c.req.raw.headers);
    if (result.error) return c.json(result, 400);

    const auth = await getAuth();
    const signIn = await auth.api.signInUsername({ body: { username: String(body.username).trim().toLowerCase(), password: String(body.password) }, headers: c.req.raw.headers, asResponse: true });
    return signIn;
  });

  app.route("/", mobileSignInRoutes());
  app.use("/api/mcp-servers/oauth/callback", mcpHandBack);

  app.route("/api", mcpProxyRoutes());
  app.route("/api", llmProxyRoutes());
  app.route("/api", pushAnswerRoutes());

  app.use("/api/*", async (c, next) => {
    if (!isSameOrigin(c.req.raw)) return c.json({ error: "Cross-site request blocked" }, 403);
    const session = await getSession(c.req.raw.headers);
    if (!session) return c.json({ error: "Sign in to continue" }, 401);
    c.set("session", session);
    c.set("profile", activeProfile(session.session.id, session.user.id));
    await next();
  });

  for (const path of ["/api/server/update", "/api/server/storage", "/api/server/storage/*", "/api/server/backups", "/api/server/backups/*", "/api/box/update", "/api/box/reset", "/api/onboarding/*", "/api/users", "/api/users/*", "/api/oidc", "/api/oidc/*", "/api/usage/sharing"]) {
    app.use(path, requireAdmin);
  }
  app.on(["POST", "PATCH", "PUT", "DELETE"], ["/api/settings"], requireAdmin);

  // The person, as the open profile shows them: its picture, colour and talk, the person's own role.
  app.get("/api/me", (c) => {
    const person = getUser(personId(c));
    const user = getUser(userId(c));
    return person && user ? c.json({ user: { ...user, id: person.id, role: person.role } }) : c.json({ error: "Sign in to continue" }, 401);
  });

  app.get("/api/me/avatar", (c) => {
    const avatar = getAvatar(userId(c));
    if (!avatar) return c.json({ error: "There's no picture" }, 404);
    return new Response(Buffer.from(avatar.data), {
      headers: { "Content-Type": avatar.mediaType, "Cache-Control": "private, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" },
    });
  });

  app.put("/api/me/avatar", async (c) => {
    const form = await c.req.formData().catch(() => null);
    const file = form?.get("file");
    if (!(file instanceof File)) return c.json({ error: "Send the picture as a file" }, 400);
    if (file.size > AVATAR_MAX_BYTES) return c.json({ error: "The picture must be under 2 MB" }, 413);
    try {
      const avatar = setAvatar(userId(c), new Uint8Array(await file.arrayBuffer()));
      return c.json({ avatar });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : "Could not save the picture" }, 400);
    }
  });

  app.delete("/api/me/avatar", (c) => {
    clearAvatar(userId(c));
    return c.body(null, 204);
  });

  app.put("/api/me/accent", async (c) => {
    const body = await readBody(c);
    if (!isAccent(body.accent)) return c.json({ error: "Pick one of the colors on offer" }, 400);
    setUserAccent(userId(c), body.accent);
    return c.json({ accent: body.accent });
  });

  app.put("/api/me/talk", async (c) => {
    const body = await readBody(c);
    const talk = userTalk(userId(c));
    if (body.style !== undefined && !isReplyStyle(body.style)) return c.json({ error: "Pick one of the styles on offer" }, 400);
    if (body.emoji !== undefined && !isEmojiLevel(body.emoji)) return c.json({ error: "Pick more, default or less emoji" }, 400);
    const next = { style: isReplyStyle(body.style) ? body.style : talk.style, emoji: isEmojiLevel(body.emoji) ? body.emoji : talk.emoji };
    setUserTalk(userId(c), next);
    return c.json(next);
  });

  app.route("/api", signInsRoutes());
  app.route("/api", profilesRoutes());
  app.route("/api", botsRoutes());
  app.route("/api", threadsRoutes());
  app.route("/api", approvalsRoutes());
  app.route("/api", routinesRoutes());
  app.route("/api", settingsRoutes());
  app.route("/api", connectionsRoutes());
  app.route("/api", boxRoutes());
  app.route("/api", eventsRoutes());
  app.route("/api", exportsRoutes());
  app.route("/api", teachingsRoutes());
  app.route("/api", skillsRoutes());
  app.route("/api", mcpRoutes());
  app.route("/api", secretsRoutes());
  app.route("/api", securityRoutes());
  app.route("/api", detailsRoutes());
  app.route("/api", shoppingRoutes());
  app.route("/api", providerRoutes());
  app.route("/api", usageRoutes());
  app.route("/api", pushRoutes());
  app.route("/api", checkInsRoutes());
  app.route("/api", usersRoutes());
  app.route("/api", releaseRoutes());
  app.route("/api", serverRoutes());

  app.notFound((c) => c.json({ error: "There's nothing at that address" }, 404));
  app.onError((error, c) => {
    console.error("[gond]", error);
    return c.json({ error: error.message || "Something went wrong. Try again in a moment." }, 500);
  });
  return app;
}
