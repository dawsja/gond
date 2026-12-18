import { deleteArtifactSchema, restoreArtifactSchema, type ArtifactKind } from "@gond/shared";
import { Hono } from "hono";
import { ownsThread, userId } from "../access.ts";
import type { Env } from "../app.ts";
import { ArtifactError, artifactHistory, deleteArtifact, readArtifact, saveArtifact } from "../data/artifacts.ts";
import { readBody } from "./body.ts";

const extension: Record<ArtifactKind, string> = { markdown: "md", html: "html", svg: "svg", dashboard: "json", calculator: "json" };
const base = "/threads/:threadId/artifacts/:id";

function numberOf(value: string) {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) throw new ArtifactError(400, "invalid_revision", "Choose a version from the history");
  return Number(value);
}

export function artifactRoutes() {
  const app = new Hono<Env>();
  const protect = app.basePath(base);
  protect.use("*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Cross-Origin-Resource-Policy", "same-origin");
    const site = c.req.header("sec-fetch-site");
    if (site && site !== "same-origin" && site !== "none") return c.json({ error: "Open this artifact in Gond" }, 403);
    if (!ownsThread(c, c.req.param("threadId")!)) return c.json({ error: "Couldn't find that artifact" }, 404);
    await next();
  });
  protect.onError((error, c) => {
    if (error instanceof ArtifactError) return c.json({ code: error.code, error: error.message }, error.status);
    return c.json({ error: "Couldn't open this artifact. Try again." }, 500);
  });
  protect.get("/", (c) => {
    const { threadId, id } = c.req.param();
    const before = c.req.query("before");
    return c.json(artifactHistory({ userId: userId(c), threadId }, id, before === undefined ? undefined : numberOf(before)));
  });
  protect.get("/versions/:n", (c) => {
    const { threadId, id, n } = c.req.param();
    return c.json(readArtifact({ userId: userId(c), threadId }, id, numberOf(n)));
  });
  protect.get("/versions/:n/download", (c) => {
    const { threadId, id, n } = c.req.param();
    const version = readArtifact({ userId: userId(c), threadId }, id, numberOf(n));
    c.header("Content-Disposition", `attachment; filename="artifact-v${version.revision}.${extension[version.kind]}"`);
    c.header("Content-Type", "application/octet-stream");
    c.header("Content-Security-Policy", "sandbox; default-src 'none'");
    return c.body(new TextEncoder().encode(version.source));
  });
  protect.post("/restore", async (c) => {
    const { threadId, id } = c.req.param();
    const parsed = restoreArtifactSchema.safeParse(await readBody(c));
    if (!parsed.success) return c.json({ error: "Choose a version to restore" }, 400);
    return c.json(saveArtifact({ type: "restore", actor: { threadId, userId: userId(c) }, id, input: parsed.data }), 201);
  });
  protect.delete("/", async (c) => {
    const { threadId, id } = c.req.param();
    const parsed = deleteArtifactSchema.safeParse(await readBody(c));
    if (!parsed.success) return c.json({ error: "Open the latest version first" }, 400);
    deleteArtifact({ threadId, userId: userId(c) }, id, parsed.data.baseRevision);
    return c.body(null, 204);
  });
  return protect;
}
