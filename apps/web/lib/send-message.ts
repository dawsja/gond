import type { Message } from "@gond/shared";
import { api } from "@/lib/api";

type Send = { body: string; replyTo?: string; after?: boolean; files?: File[]; editing?: string };

function sameSend(a: Send, b: Send) {
  const files = a.files ?? [];
  return a.body === b.body && a.replyTo === b.replyTo && a.editing === b.editing && Boolean(a.after) === Boolean(b.after)
    && files.length === (b.files?.length ?? 0) && files.every((file, index) => file === b.files?.[index]);
}

function requestBody({ body, after, replyTo, files }: Send, clientMessageId: string) {
  if (!files?.length) return JSON.stringify({ body, after, replyTo, clientMessageId });
  const data = new FormData();
  data.set("body", body);
  data.set("clientMessageId", clientMessageId);
  if (after) data.set("after", "1");
  if (replyTo) data.set("replyTo", replyTo);
  for (const file of files) data.append("files", file, file.name);
  return data;
}

export function messageSender(threadId: string) {
  let pending: { input: Send; id: string } | null = null;
  return async (input: Send) => {
    if (!pending || !sameSend(pending.input, input)) {
      const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, "0")).join("");
      pending = { input, id };
    }
    const attempt = pending;
    const data = await api<{ message: Message }>(`/api/threads/${threadId}/messages`, { method: "POST", body: requestBody(input, attempt.id) });
    if (!data?.message) throw new Error("Couldn't confirm the message. Try again.");
    if (pending === attempt) pending = null;
    return data;
  };
}
