import { artifactFiltersSchema, artifactRetentionSchema, bulkDeleteArtifactsSchema, deleteArtifactSchema, restoreArtifactSchema, type ArtifactKind } from "@gond/shared";
import { Hono, type MiddlewareHandler } from "hono";
import { ownsThread, userId } from "../access.ts";
import type { Env } from "../app.ts";
import { ArtifactError, artifactHistory, artifactRetention, deleteArtifact, deleteArtifacts, listArtifacts, readArtifact, saveArtifact, setArtifactRetention } from "../data/artifacts.ts";
import { readBody } from "./body.ts";

const extension: Record<ArtifactKind, string> = { markdown: "md", html: "html", svg: "svg", dashboard: "json", calculator: "json" };
const base = "/threads/:threadId/artifacts/:id";

function numberOf(value: string) {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) throw new ArtifactError(400, "invalid_revision", "Choose a version from the history");
  return Number(value);
}

export function artifactRoutes() {
  const app = new Hono<Env>();
  const protect: MiddlewareHandler<Env> = async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Cross-Origin-Resource-Policy", "same-origin");
    const site = c.req.header("sec-fetch-site");
    if (site && site !== "same-origin" && site !== "none") return c.json({ error: "Open this artifact in Gond" }, 403);
    await next();
  };
  app.onError((error, c) => {
    if (error instanceof ArtifactError) return c.json({ code: error.code, error: error.message }, error.status);
    return c.json({ error: "Couldn't open this artifact. Try again." }, 500);
  });
  app.use("/artifacts/*", protect);
  app.get("/artifacts", (c) => {
    const parsed = artifactFiltersSchema.safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: "Check your artifact filters" }, 400);
    if (parsed.data.threadId && !ownsThread(c, parsed.data.threadId)) return c.json({ error: "Couldn't find that chat" }, 404);
    return c.json(listArtifacts(userId(c), parsed.data));
  });
  app.get("/artifacts/retention", (c) => c.json({ keepDays: artifactRetention(userId(c)) }));
  app.put("/artifacts/retention", async (c) => {
    const parsed = artifactRetentionSchema.safeParse(await readBody(c));
    if (!parsed.success) return c.json({ error: "Choose Off, 30, 60 or 90 days" }, 400);
    setArtifactRetention(userId(c), parsed.data.keepDays);
    return c.json(parsed.data);
  });
  app.post("/artifacts/bulk-delete", async (c) => {
    const parsed = bulkDeleteArtifactsSchema.safeParse(await readBody(c));
    if (!parsed.success) return c.json({ error: "Check the selected artifacts" }, 400);
    deleteArtifacts(userId(c), parsed.data.items);
    return c.body(null, 204);
  });

  const thread = app.basePath(base);
  thread.use("*", protect, async (c, next) => {
    if (!ownsThread(c, c.req.param("threadId")!)) return c.json({ error: "Couldn't find that artifact" }, 404);
    await next();
  });
  thread.get("/", (c) => {
    const { threadId, id } = c.req.param();
    const before = c.req.query("before");
    return c.json(artifactHistory({ userId: userId(c), threadId }, id, before === undefined ? undefined : numberOf(before)));
  });
  thread.get("/versions/:n", (c) => {
    const { threadId, id, n } = c.req.param();
    return c.json(readArtifact({ userId: userId(c), threadId }, id, numberOf(n)));
  });
  thread.get("/versions/:n/download", (c) => {
    const { threadId, id, n } = c.req.param();
    const version = readArtifact({ userId: userId(c), threadId }, id, numberOf(n));
    c.header("Content-Disposition", `attachment; filename="artifact-v${version.revision}.${extension[version.kind]}"`);
    c.header("Content-Type", "application/octet-stream");
    c.header("Content-Security-Policy", "sandbox; default-src 'none'");
    return c.body(new TextEncoder().encode(version.source));
  });
  thread.post("/restore", async (c) => {
    const { threadId, id } = c.req.param();
    const parsed = restoreArtifactSchema.safeParse(await readBody(c));
    if (!parsed.success) return c.json({ error: "Choose a version to restore" }, 400);
    return c.json(saveArtifact({ type: "restore", actor: { threadId, userId: userId(c) }, id, input: parsed.data }), 201);
  });
  thread.delete("/", async (c) => {
    const { threadId, id } = c.req.param();
    const parsed = deleteArtifactSchema.safeParse(await readBody(c));
    if (!parsed.success) return c.json({ error: "Open the latest version first" }, 400);
    deleteArtifact({ threadId, userId: userId(c) }, id, parsed.data.baseRevision);
    return c.body(null, 204);
  });
  return app;
}
