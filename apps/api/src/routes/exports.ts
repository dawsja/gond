import { isExportRange } from "@gond/shared";
import { Hono } from "hono";
import { ownBot, ownsThread, userId } from "../access.ts";
import type { Env } from "../app.ts";
import { exportChats, exportFileName, exportLabel, exportSince, runExport } from "../chat-export.ts";
import { createExport, deleteExport, exportFile, getExport, listExports, preparingExport } from "../data/exports.ts";
import { HermesExportError, hermesExport } from "../hermes-export.ts";
import { readBody } from "./body.ts";

export function exportsRoutes() {
  const app = new Hono<Env>();
  const preparingHermes = new Set<string>();

  app.get("/exports", (c) => c.json({ exports: listExports(userId(c)) }));

  app.post("/exports/hermes", async (c) => {
    const { botId, includeChat = false, format = "profile" } = await readBody(c);
    const bot = typeof botId === "string" ? ownBot(c, botId) : null;
    if (!bot || !ownsThread(c, bot.threadId)) return c.json({ error: "Couldn't find that bot." }, 404);
    if (typeof includeChat !== "boolean") return c.json({ error: "Choose whether to include chat history." }, 400);
    if (format !== "profile" && format !== "sessions") return c.json({ error: "Choose an agent or a chat." }, 400);
    if (preparingHermes.has(bot.userId)) return c.json({ error: "Wait for the current Hermes export to finish." }, 409);
    preparingHermes.add(bot.userId);
    try {
      const file = await hermesExport(bot, { includeChat, format });
      return new Response(file.data, {
        headers: {
          "Content-Type": format === "sessions" ? "application/json" : "application/gzip",
          "Content-Disposition": `attachment; filename="${file.filename}"`,
          "Content-Length": String(file.data.byteLength),
          "Content-Security-Policy": "sandbox",
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
          "X-Gond-Review": String(file.review),
          "X-Gond-Chat": String(file.chat),
        },
      });
    } catch (error) {
      if (error instanceof HermesExportError) return c.json({ error: error.message }, 400);
      return c.json({ error: "Couldn't prepare the Hermes agent. Try again." }, 500);
    } finally {
      preparingHermes.delete(bot.userId);
    }
  });

  app.post("/exports", async (c) => {
    const body = await readBody(c);
    const range = body.range === undefined ? "all" : body.range;
    if (!isExportRange(range)) return c.json({ error: "Pick how far back to go from the list" }, 400);
    const threadId = body.threadId === undefined || body.threadId === null ? null : body.threadId;
    if (threadId !== null && (typeof threadId !== "string" || !ownsThread(c, threadId))) return c.json({ error: "Couldn't find that chat" }, 404);
    const me = userId(c);
    if (preparingExport(me)) return c.json({ error: "An export is already being prepared. Wait for it to finish, or delete it." }, 409);
    const chats = exportChats(me, threadId);
    if (!chats.length) return c.json({ error: "There are no chats to export yet." }, 400);
    const label = exportLabel(threadId ? chats[0]!.name : null, range);
    const job = createExport({ userId: me, threadId, since: exportSince(range), label, total: chats.length });
    void runExport(job, label);
    return c.json({ export: getExport(job.id, me) }, 202);
  });

  app.get("/exports/:id/download", (c) => {
    const file = exportFile(c.req.param("id"), userId(c));
    if (!file) return c.json({ error: "That export isn't kept any more. Start a new one." }, 404);
    return new Response(Buffer.from(file.data), {
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="${exportFileName(file.meta.createdAt, userId(c))}"`,
        "Content-Length": String(file.data.byteLength),
        "Content-Security-Policy": "sandbox",
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });

  app.delete("/exports/:id", (c) => {
    if (!deleteExport(c.req.param("id"), userId(c))) return c.json({ error: "Couldn't find that export" }, 404);
    return c.body(null, 204);
  });

  return app;
}
