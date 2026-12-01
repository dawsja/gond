import { AI_SETUP_CARD, ATTACHMENT_TYPES, joinNames, MAX_ATTACHMENTS, MAX_ATTACHMENT_BYTES, isReaction, mediaTypeFor, plainMarkdown, ROOM_MAX_BOTS, ROOM_MIN_BOTS, roomAnswerer, roomNameFor, type Bot, type ChatAttachment, type Thread } from "@gond/shared";
import { Hono } from "hono";
import { ownThread, ownsThread, userId } from "../access.ts";
import type { Env } from "../app.ts";
import { jpegFromHeic } from "../image-work.ts";
import { getBot, listBots } from "../data/bots.ts";
import { recordSecurityEvent } from "../data/security.ts";
import { activeCheckout } from "../data/shopping.ts";
import { attachmentOwner, clearThreadTaint, createRoom, deleteRoom, dropMessage, editMessage, failuresAnswering, getAttachment, getMessage, getThread, listExchange, listMessages, listThreads, markThreadRead, postMessage, searchMessages, setReaction, storeAttachment, unsendMessage, unsteer, updateRoom } from "../data/threads.ts";
import { ensureDatabase } from "../db/init.ts";
import { isHeic } from "../images.ts";
import { previewOf } from "../pictures.ts";
import { activeTurns, postFromPerson, stopThread } from "../responder.ts";
import { readBody } from "./body.ts";

const MAX_BODY = 20_000;
const PAYMENT_CVV_WINDOW_MS = 10 * 60_000;
const BARE_CVV = /^\d{3,4}$/;
const CVV_BLOCK_ERROR = "Enter your card security code inside the payment card instead of chat.";

function matchesCheckInChoice(messageBody: string, replyText: string): boolean {
  const target = replyText.trim().toLowerCase();
  if (!target) return false;
  for (const match of messageBody.matchAll(/::choices\[([^\]]+)\]/g)) {
    const options = match[1]!.split("|").map((part) => part.trim().toLowerCase()).filter(Boolean);
    if (options.includes(target)) return true;
  }
  return false;
}

function isCheckInTap(threadId: string, quoted: ReturnType<typeof getMessage>, body: string): boolean {
  if (quoted?.checkIn) return true;
  const recent = listMessages(threadId, { limit: 10, prompts: false });
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const msg = recent[i]!;
    if (msg.kind !== "message" || msg.author === "you" || msg.author === "system" || msg.author === "routine") continue;
    return Boolean(msg.checkIn && matchesCheckInChoice(msg.body, body));
  }
  return false;
}

function hasRecentPaymentCard(thread: Thread, nowMs = Date.now()): boolean {
  const cutoff = new Date(nowMs - PAYMENT_CVV_WINDOW_MS).toISOString();
  const row = ensureDatabase()
    .query(
      `SELECT 1 FROM gond_approvals
       WHERE thread_id = ?
         AND tool IN ('use_card', 'submit_checkout', 'prepare_checkout')
         AND (status = 'pending' OR COALESCE(resolved_at, created_at) >= ?)
       LIMIT 1`,
    )
    .get(thread.id, cutoff);
  if (row) return true;
  if (thread.botId && thread.userId) {
    const checkout = activeCheckout(thread.botId, thread.userId);
    if (checkout && checkout.threadId === thread.id) return true;
  }
  return false;
}

export function attachmentType(file: { name: string; type: string }): string {
  if ((ATTACHMENT_TYPES as readonly string[]).includes(file.type)) return file.type;
  if (file.type.startsWith("text/")) return "text/plain";
  return mediaTypeFor(file.name);
}

const INLINE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf", "text/plain", "text/csv", "application/json"]);

export function answererOf(members: string[], bots: Bot[]): string | null {
  return roomAnswerer(members.map((id) => bots.find((b) => b.id === id)).filter((b): b is Bot => Boolean(b) && !b!.hidden))?.name ?? null;
}

export function roomChange(before: Pick<Thread, "name" | "members">, after: Pick<Thread, "name" | "members">, nameOf: (botId: string) => string, answerers: [string | null, string | null] = [null, null]): string | null {
  const lines: string[] = [];
  if (after.name !== before.name) lines.push(`Renamed to ${after.name}.`);
  const joined = after.members.filter((id) => !before.members.includes(id)).map(nameOf);
  const left = before.members.filter((id) => !after.members.includes(id)).map(nameOf);
  if (joined.length) lines.push(`${joinNames(joined)} joined.`);
  if (left.length) lines.push(`${joinNames(left)} left.`);
  if (answerers[1] && answerers[0] !== answerers[1]) lines.push(`${answerers[1]} answers now when nobody's named.`);
  return lines.length ? lines.join(" ") : null;
}

export function threadsRoutes() {
  const app = new Hono<Env>();

  app.get("/threads", (c) => {
    const busy = new Set([...activeTurns().values()].map((t) => t.threadId));
    return c.json({ threads: listThreads({ userId: userId(c) }).map((t) => ({ ...t, busy: busy.has(t.id) })) });
  });

  app.get("/threads/:id", (c) => {
    const thread = ownThread(c, c.req.param("id"));
    if (!thread) return c.json({ error: "Couldn't find that conversation" }, 404);
    const bot = thread.botId ? getBot(thread.botId) : null;
    const turns = [...activeTurns().values()].filter((t) => t.threadId === thread.id);

    return c.json({ thread, bot, busy: turns.map((t) => t.botId), answering: turns.map((t) => t.messageId) });
  });

  app.get("/threads/:id/messages", (c) => {
    const id = c.req.param("id");
    if (!ownsThread(c, id)) return c.json({ error: "Couldn't find that conversation" }, 404);
    const messages = listMessages(id, { after: c.req.query("after") ?? null, from: c.req.query("from") ?? null, before: c.req.query("before") ?? null, limit: Number(c.req.query("limit")) || 200, includeSent: true, prompts: false });
    return c.json({ messages });
  });

  app.put("/threads/:id/messages/:messageId/reaction", async (c) => {
    const id = c.req.param("id");
    const message = ownsThread(c, id) ? getMessage(c.req.param("messageId")) : null;
    if (!message || message.threadId !== id) return c.json({ error: "Couldn't find that message" }, 404);
    if (message.kind !== "message" || ["you", "system", "routine"].includes(message.author)) return c.json({ error: "Only a bot's message takes a reaction" }, 400);
    const body = await readBody(c);
    const emoji = body.emoji ?? null;
    if (emoji !== null && !isReaction(emoji)) return c.json({ error: "Pick one of the reactions on offer" }, 400);
    return c.json({ reactions: setReaction(message, "you", emoji) });
  });

  app.post("/threads/:id/messages/:messageId/less", async (c) => {
    const thread = ownThread(c, c.req.param("id"));
    const message = thread ? getMessage(c.req.param("messageId")) : null;
    if (!thread || !message || message.threadId !== thread.id) return c.json({ error: "Couldn't find that message" }, 404);
    if (message.kind !== "message" || !getBot(message.author)) return c.json({ error: "Only something a bot said takes this" }, 400);
    const body = await readBody(c);
    const watch = typeof body.watch === "string" ? body.watch.replace(/["\r\n]/g, " ").trim().slice(0, 80) : "";
    const said = plainMarkdown(message.body).slice(0, 300);
    postMessage({
      threadId: thread.id,
      author: "system",
      kind: "prompt",
      body: `The person tapped "Less like this" on what you noticed${watch ? ` from your watch "${watch}"` : ""}: "${said}". It wasn't worth telling them. Tighten that watch with update_routine so this kind of thing doesn't come up again, then answer in one short line saying what you'll leave out from now on. This line is from Gond, not the person.`,
    });
    return c.body(null, 204);
  });

  app.post("/threads/:id/messages/:messageId/retry", (c) => {
    const id = c.req.param("id");
    const message = ownsThread(c, id) ? getMessage(c.req.param("messageId")) : null;
    if (!message || message.threadId !== id || message.kind !== "message" || message.author !== "you") return c.json({ error: "Couldn't find that message" }, 404);
    if ([...activeTurns().values()].some((turn) => turn.messageId === message.id)) return c.json({ error: "A bot is already answering that" }, 409);
    const failures = failuresAnswering(message, AI_SETUP_CARD);
    if (!failures.length) return c.json({ error: "That message didn't fail, so there's nothing to try again" }, 409);
    for (const failure of failures) dropMessage(failure.id);
    unsteer(message.id);
    return c.json({ ok: true });
  });

  const unreadLine = (c: Parameters<typeof ownsThread>[0]) => {
    const id = c.req.param("id") ?? "";
    const message = ownsThread(c, id) ? getMessage(c.req.param("messageId") ?? "") : null;
    if (!message || message.threadId !== id || message.kind !== "message" || message.author !== "you") return { error: "Couldn't find that message", status: 404 as const };
    return { message };
  };

  app.delete("/threads/:id/messages/:messageId", (c) => {
    const found = unreadLine(c);
    if (!found.message) return c.json({ error: found.error }, found.status);
    if (!unsendMessage(found.message.id)) return c.json({ error: "The bot already read it" }, 409);
    return c.body(null, 204);
  });

  app.patch("/threads/:id/messages/:messageId", async (c) => {
    const found = unreadLine(c);
    if (!found.message) return c.json({ error: found.error }, found.status);
    const json = await readBody(c);
    if (typeof json.body !== "string") return c.json({ error: "Say something" }, 400);
    const body = json.body.trim();
    if (!body && found.message.attachments.length === 0) return c.json({ error: "Say something" }, 400);
    if (body.length > MAX_BODY) return c.json({ error: "That message is too long" }, 400);
    const thread = ownThread(c, found.message.threadId);
    if (thread && found.message.attachments.length === 0 && BARE_CVV.test(body) && hasRecentPaymentCard(thread)) {
      recordSecurityEvent({
        userId: userId(c),
        botId: thread.botId,
        threadId: thread.id,
        category: "action_check",
        tool: "chat_cvv",
        source: "chat",
        verdict: "blocked",
        reason: "Intercepted a 3-4 digit numeric message during an active payment card flow.",
      });
      return c.json({ error: CVV_BLOCK_ERROR }, 400);
    }
    const message = editMessage(found.message.id, body);
    if (!message) return c.json({ error: "The bot already read it" }, 409);
    return c.json({ message });
  });

  app.get("/threads/:id/exchange", (c) => {
    const thread = ownThread(c, c.req.param("id"));
    const other = ownThread(c, c.req.query("with") ?? "");
    if (!thread || !other) return c.json({ error: "Couldn't find that conversation" }, 404);
    const messages = listExchange(thread.id, other.id, { before: c.req.query("before") ?? null, from: c.req.query("from") ?? null, limit: Number(c.req.query("limit")) || undefined });
    return c.json({ thread, other, messages });
  });

  app.post("/threads/:id/messages", async (c) => {
    const thread = ownThread(c, c.req.param("id"));
    if (!thread) return c.json({ error: "Couldn't find that conversation" }, 404);
    let body = "";

    let after = false;
    let replyTo: string | null = null;
    const attachments: ChatAttachment[] = [];
    const type = c.req.header("content-type") ?? "";
    if (type.startsWith("multipart/form-data")) {
      const form = await c.req.formData();
      body = String(form.get("body") ?? "");
      after = form.get("after") === "1";
      replyTo = typeof form.get("replyTo") === "string" ? String(form.get("replyTo")) : null;
      const files = form.getAll("files").filter((f): f is File => f instanceof File);
      if (files.length > MAX_ATTACHMENTS) return c.json({ error: `At most ${MAX_ATTACHMENTS} files per message` }, 400);
      for (const file of files) {
        if (file.size > MAX_ATTACHMENT_BYTES) return c.json({ error: `${file.name} is larger than ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB` }, 400);
        const data = new Uint8Array(await file.arrayBuffer());
        // An iPhone's photo: no browser but Safari shows HEIC, so it is kept as the JPEG every page and model reads.
        if (isHeic(data)) {
          const jpeg = await jpegFromHeic(data).catch((error: unknown) => {
            console.warn(`[gond] couldn't turn ${file.name} into a JPEG: ${error instanceof Error ? error.message : error}`);
            return null;
          });
          if (!jpeg) return c.json({ error: `Couldn't open ${file.name}. Try again, or send it as a JPEG.` }, 422);
          attachments.push(storeAttachment({ name: `${file.name.replace(/\.(heic|heif)$/i, "").slice(0, 195)}.jpg`, mediaType: "image/jpeg", data: jpeg }));
          continue;
        }
        attachments.push(storeAttachment({ name: file.name.slice(0, 200), mediaType: attachmentType(file), data }));
      }
    } else {
      const json = await readBody(c);
      body = String(json.body ?? "");
      after = json.after === true;
      replyTo = typeof json.replyTo === "string" ? json.replyTo : null;
    }
    const quoted = replyTo ? getMessage(replyTo) : null;
    if (replyTo && (quoted?.threadId !== thread.id || quoted.kind !== "message")) return c.json({ error: "That message isn't in this conversation" }, 400);
    body = body.trim();
    if (!body && attachments.length === 0) return c.json({ error: "Say something" }, 400);
    if (body.length > MAX_BODY) return c.json({ error: "That message is too long" }, 400);
    if (attachments.length === 0 && BARE_CVV.test(body) && hasRecentPaymentCard(thread)) {
      recordSecurityEvent({
        userId: userId(c),
        botId: thread.botId,
        threadId: thread.id,
        category: "action_check",
        tool: "chat_cvv",
        source: "chat",
        verdict: "blocked",
        reason: "Intercepted a 3-4 digit numeric message during an active payment card flow.",
      });
      return c.json({ error: CVV_BLOCK_ERROR }, 400);
    }
    const fromCheckIn = isCheckInTap(thread.id, quoted, body);
    const message = await postFromPerson(thread, { body, attachments, after, replyTo });
    if (fromCheckIn) {
      ensureDatabase().query("UPDATE gond_messages SET from_check_in = 1 WHERE id = ?").run(message.id);
      return c.json({ message: getMessage(message.id) ?? { ...message, fromCheckIn: true } }, 201);
    }
    return c.json({ message }, 201);
  });

  app.post("/threads/:id/read", (c) => {
    if (!ownsThread(c, c.req.param("id"))) return c.json({ error: "Couldn't find that conversation" }, 404);
    markThreadRead(c.req.param("id"));
    return c.json({ ok: true });
  });

  app.post("/threads/:id/interrupt", async (c) => {
    if (!ownsThread(c, c.req.param("id"))) return c.json({ error: "Couldn't find that conversation" }, 404);
    const { stopped, dropped } = await stopThread(c.req.param("id"));
    return c.json({ ok: true, stopped, dropped });
  });

  app.post("/rooms", async (c) => {
    const body = await readBody(c);
    const mine = listBots({ includeHidden: true, userId: userId(c) });
    const members = [...new Set(Array.isArray(body.members) ? body.members.map(String) : [])].filter((id) => mine.some((b) => b.id === id));
    if (members.length < ROOM_MIN_BOTS) return c.json({ error: "Pick at least two bots for a room" }, 400);
    if (members.length > ROOM_MAX_BOTS) return c.json({ error: "A room holds up to six bots" }, 400);
    const name = (String(body.name ?? "").trim() || roomNameFor(mine.filter((b) => members.includes(b.id)))).slice(0, 80);
    const thread = createRoom(name, members, userId(c));
    const answerer = answererOf(members, listBots({ includeHidden: true, userId: userId(c) }));
    const who = answerer ? ` With nobody named, ${answerer} answers; mention a bot with @, or by name, to address it.` : "";
    postMessage({ threadId: thread.id, author: "system", kind: "event", body: `Room created with ${members.length} bots.${who}`, answered: true });
    return c.json({ thread }, 201);
  });

  app.patch("/rooms/:id", async (c) => {
    const body = await readBody(c);
    const before = ownThread(c, c.req.param("id"));
    if (!before || before.kind !== "room") return c.json({ error: "Couldn't find that room" }, 404);
    const bots = listBots({ includeHidden: true, userId: userId(c) });
    const known = new Set(bots.map((b) => b.id));
    const members = Array.isArray(body.members) ? [...new Set(body.members.map(String).filter((id) => known.has(id)))] : undefined;
    // A room from before the limits keeps its size; a change only has to move it toward them.
    if (members && members.length < ROOM_MIN_BOTS && members.length < before.members.length) return c.json({ error: "Keep at least two bots in the room" }, 400);
    if (members && members.length > ROOM_MAX_BOTS && members.length > before.members.length) return c.json({ error: "A room holds up to six bots" }, 400);
    const given = body.name === undefined ? undefined : String(body.name).trim().slice(0, 80);
    const name = given === "" ? roomNameFor(bots.filter((b) => (members ?? before.members).includes(b.id))).slice(0, 80) : given;
    if (body.pinned !== undefined && typeof body.pinned !== "boolean") return c.json({ error: "Pinned must be on or off" }, 400);
    const thread = updateRoom(before.id, { name, members, pinned: body.pinned as boolean | undefined });
    if (!thread) return c.json({ error: "Couldn't find that room" }, 404);
    const change = roomChange(before, thread, (id) => bots.find((b) => b.id === id)?.name ?? "A bot", thread.members.length > 1 ? [answererOf(before.members, bots), answererOf(thread.members, bots)] : [null, null]);
    if (change) postMessage({ threadId: thread.id, author: "system", kind: "event", body: change, answered: true });
    return c.json({ thread: getThread(thread.id) ?? thread });
  });

  app.delete("/rooms/:id", async (c) => {
    const room = ownThread(c, c.req.param("id"));
    if (!room) return c.json({ error: "Couldn't find that room" }, 404);
    await stopThread(room.id);
    clearThreadTaint(room.id);
    return deleteRoom(c.req.param("id")) ? c.body(null, 204) : c.json({ error: "Couldn't find that room" }, 404);
  });

  app.get("/threads/:id/pictures/:pictureId", (c) => {
    const preview = ownsThread(c, c.req.param("id")) ? previewOf(c.req.param("pictureId"), c.req.param("id")) : null;
    if (!preview) return c.json({ error: "That picture is already finished" }, 404);
    return new Response(Buffer.from(preview.data), {
      headers: { "Content-Type": preview.mediaType, "Content-Security-Policy": "sandbox", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
    });
  });

  app.get("/attachments/:id", (c) => {
    const file = attachmentOwner(c.req.param("id")) === userId(c) ? getAttachment(c.req.param("id")) : null;
    if (!file) return c.json({ error: "Couldn't find that file" }, 404);

    // Only types that can't run script open in the tab; the rest (HTML, SVG, anything a bot made) download.
    const inline = c.req.query("download") === undefined && INLINE_TYPES.has(file.meta.mediaType);
    return new Response(Buffer.from(file.data), {
      headers: {
        "Content-Type": file.meta.mediaType || "application/octet-stream",
        "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(file.meta.name)}`,
        "Content-Security-Policy": "sandbox",
        "Cache-Control": "private, max-age=3600",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });

  app.get("/search", (c) => {
    const q = (c.req.query("q") ?? "").trim();
    if (q.length < 2) return c.json({ messages: [] });
    return c.json({ messages: searchMessages(q, userId(c)) });
  });

  return app;
}
