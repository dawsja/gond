import { createHash } from "node:crypto";
import { redactSecretText } from "./redact.ts";

const DESTRUCTIVE_MAIL_ACTIONS = new Set([
  "GMAIL_DELETE_MESSAGE",
  "GMAIL_DELETE_DRAFT",
  "GMAIL_TRASH_MESSAGE",
  "OUTLOOK_DELETE_MESSAGE",
]);

const CALENDAR_MUTATION_ACTIONS = new Set([
  "GOOGLECALENDAR_DELETE_EVENT",
  "GOOGLECALENDAR_UPDATE_EVENT",
  "GOOGLECALENDAR_PATCH_EVENT",
]);

export interface VerifyTargetOptions {
  slug: string;
  input: Record<string, unknown>;
  fetchRead: (readSlug: string, args: Record<string, unknown>) => Promise<unknown>;
}

export interface VerifiedTarget {
  summary: string;
  fingerprint: string;
  hardcodedPrompt?: string;
}

export function isDestructiveMailAction(slug: string): boolean {
  return DESTRUCTIVE_MAIL_ACTIONS.has(slug.trim().toUpperCase());
}

export function isCalendarMutationAction(slug: string): boolean {
  return CALENDAR_MUTATION_ACTIONS.has(slug.trim().toUpperCase());
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function escapeConfirmationText(value: string): { text: string; modified: boolean } {
  const redacted = redactSecretText(value);
  const escaped = redacted.replace(/(?![\u200c\u200d])\p{Cf}/gu, (ch) => `\\u{${ch.codePointAt(0)!.toString(16)}}`);
  const collapsed = escaped.replace(/\s+/g, " ").trim();
  const modified = redacted !== value || escaped !== redacted;
  if (collapsed.length <= 160) return { text: collapsed, modified };
  const cut = collapsed.slice(0, 148).replace(/[\uD800-\uDBFF]$/, "");
  return { text: `${cut} [truncated]`, modified: true };
}

function codeFence(value: string): string {
  const longest = Math.max(0, ...(value.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence} ${value} ${fence}`;
}

function sha256Hex(payload: unknown): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function firstString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function parseGmailMessageMeta(raw: unknown, expectedId: string): {
  id: string;
  subject: string;
  from: string;
  to: string;
  cc: string;
  bcc: string;
  date: string;
} | null {
  const outer = asRecord(raw);
  if (!outer || outer.successful === false) return null;
  const data = asRecord(outer.data) ?? outer;
  const message = asRecord(data.message) ?? data;
  const id = firstString(message.id, message.messageId, message.emailId, message.message_id);
  if (!id || id !== expectedId) return null;
  const payload = asRecord(message.payload);
  const headers = Array.isArray(payload?.headers)
    ? payload.headers
    : Array.isArray(message.headers)
      ? message.headers
      : [];
  const header = (name: string): unknown =>
    headers
      .map(asRecord)
      .find((item) => typeof item?.name === "string" && item.name.toLowerCase() === name)?.value;
  const subject = firstString(message.subject, header("subject"));
  const from = firstString(message.from, message.sender, header("from"));
  const to = firstString(message.to, message.recipient, header("to"));
  const cc = firstString(message.cc, header("cc"));
  const bcc = firstString(message.bcc, header("bcc"));
  const date = firstString(message.date, message.messageTimestamp, message.internalDate, header("date"));
  if (!subject && !from && !to && !cc && !bcc) return null;
  return { id, subject, from, to, cc, bcc, date };
}

function formatOutlookAddress(value: unknown): string {
  if (typeof value === "string") return value.trim();
  const rec = asRecord(value);
  if (!rec) return "";
  const inner = asRecord(rec.emailAddress) ?? rec;
  const name = firstString(inner.name);
  const address = firstString(inner.address, inner.email);
  if (name && address) return `${name} <${address}>`;
  return address || name;
}

function parseOutlookMessageMeta(raw: unknown, expectedId: string): {
  id: string;
  subject: string;
  from: string;
  to: string;
  date: string;
} | null {
  const outer = asRecord(raw);
  if (!outer || outer.successful === false) return null;
  const data = asRecord(outer.data) ?? outer;
  const message = asRecord(data.message) ?? data;
  const id = firstString(message.id, message.messageId, message.message_id);
  if (!id || id !== expectedId) return null;
  const subject = firstString(message.subject);
  const from = formatOutlookAddress(message.from ?? message.sender);
  const toList = Array.isArray(message.toRecipients)
    ? message.toRecipients.map(formatOutlookAddress).filter(Boolean).join(", ")
    : formatOutlookAddress(message.to);
  const date = firstString(message.receivedDateTime, message.sentDateTime, message.date);
  if (!subject && !from && !toList) return null;
  return { id, subject, from, to: toList, date };
}

function buildMailFields(meta: { subject?: string; from?: string; to?: string; cc?: string; bcc?: string; date?: string }): {
  promptFields: string[];
  summaryFields: string[];
  incomplete: boolean;
} {
  let incomplete = false;
  const promptFields: string[] = [];
  const summaryFields: string[] = [];
  const entries: Array<[string, string | undefined]> = [
    ["subject", meta.subject],
    ["from", meta.from],
    ["to", meta.to],
    ["cc", meta.cc],
    ["bcc", meta.bcc],
    ["date", meta.date],
  ];
  for (const [label, raw] of entries) {
    if (!raw) continue;
    const safe = escapeConfirmationText(raw);
    if (safe.modified) incomplete = true;
    if (!safe.text) continue;
    promptFields.push(`${label} ${codeFence(safe.text)}`);
    summaryFields.push(`${label}: ${safe.text}`);
  }
  return { promptFields, summaryFields, incomplete };
}

export async function verifyDestructiveTarget(opts: VerifyTargetOptions): Promise<VerifiedTarget> {
  const slug = opts.slug.trim().toUpperCase();
  const input = opts.input ?? {};
  const userId = typeof input.user_id === "string" && input.user_id.trim() ? input.user_id.trim() : undefined;

  if (slug === "GMAIL_DELETE_MESSAGE" || slug === "GMAIL_TRASH_MESSAGE") {
    const messageId = firstString(input.message_id, input.id, input.messageId);
    if (!messageId) throw new Error("Cannot identify the Gmail message target.");
    const observed = await opts.fetchRead("GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", {
      message_id: messageId,
      format: "metadata",
      ...(userId ? { user_id: userId } : {}),
    });
    const meta = parseGmailMessageMeta(observed, messageId);
    if (!meta) throw new Error("Could not verify the Gmail message metadata before confirmation.");
    const { promptFields, summaryFields, incomplete } = buildMailFields(meta);
    if (!promptFields.length) throw new Error("Could not identify the Gmail message details.");
    const fingerprint = sha256Hex({
      kind: "gmail_message",
      id: meta.id,
      from: meta.from,
      to: meta.to,
      subject: meta.subject,
      date: meta.date,
    });
    const summary = `Gmail message (${summaryFields.join("; ")})`;
    if (slug === "GMAIL_DELETE_MESSAGE") {
      const hardcodedPrompt = `Permanently delete this Gmail message (${promptFields.join("; ")})?${incomplete ? " Some details were hidden or truncated, so this description is incomplete." : ""}`;
      return { summary, fingerprint, hardcodedPrompt };
    }
    return { summary, fingerprint };
  }

  if (slug === "GMAIL_DELETE_DRAFT") {
    const draftId = firstString(input.draft_id, input.id, input.draftId);
    if (!draftId) throw new Error("Cannot identify the Gmail draft target.");
    const observed = await opts.fetchRead("GMAIL_GET_DRAFT", {
      draft_id: draftId,
      format: "metadata",
      ...(userId ? { user_id: userId } : {}),
    });
    const outer = asRecord(observed);
    if (!outer || outer.successful === false) throw new Error("Could not verify the Gmail draft before confirmation.");
    const data = asRecord(outer.data) ?? outer;
    const draft = asRecord(data.draft) ?? data;
    const observedDraftId = firstString(draft.id, draft.draftId, draft.draft_id);
    if (!observedDraftId || observedDraftId !== draftId) {
      throw new Error("Gmail draft identifier did not match the requested draft.");
    }
    const message = asRecord(draft.message);
    const innerMessageId = firstString(message?.id, message?.messageId, message?.message_id);
    if (!message || !innerMessageId) {
      throw new Error("Could not verify the underlying message for this Gmail draft.");
    }
    const meta = parseGmailMessageMeta(message, innerMessageId);
    if (!meta) throw new Error("Could not verify the Gmail draft metadata before confirmation.");
    const { promptFields, summaryFields, incomplete } = buildMailFields(meta);
    if (!promptFields.length) throw new Error("Could not identify the Gmail draft details.");
    const fingerprint = sha256Hex({
      kind: "gmail_draft",
      id: draftId,
      messageId: meta.id,
      from: meta.from,
      to: meta.to,
      subject: meta.subject,
      date: meta.date,
    });
    const summary = `Unsent Gmail draft (${summaryFields.join("; ")})`;
    const hardcodedPrompt = `Permanently delete this unsent Gmail draft (${promptFields.join("; ")})?${incomplete ? " Some details were hidden or truncated, so this description is incomplete." : ""}`;
    return { summary, fingerprint, hardcodedPrompt };
  }

  if (slug === "OUTLOOK_DELETE_MESSAGE") {
    const messageId = firstString(input.message_id, input.id, input.messageId);
    if (!messageId) throw new Error("Cannot identify the Outlook message target.");
    const observed = await opts.fetchRead("OUTLOOK_GET_MESSAGE", { message_id: messageId });
    const meta = parseOutlookMessageMeta(observed, messageId);
    if (!meta) throw new Error("Could not verify the Outlook message metadata before confirmation.");
    const { promptFields, summaryFields, incomplete } = buildMailFields(meta);
    if (!promptFields.length) throw new Error("Could not identify the Outlook message details.");
    const fingerprint = sha256Hex({
      kind: "outlook_message",
      id: meta.id,
      from: meta.from,
      to: meta.to,
      subject: meta.subject,
      date: meta.date,
    });
    const summary = `Outlook message (${summaryFields.join("; ")})`;
    const hardcodedPrompt = `Permanently delete this Outlook message (${promptFields.join("; ")})?${incomplete ? " Some details were hidden or truncated, so this description is incomplete." : ""}`;
    return { summary, fingerprint, hardcodedPrompt };
  }

  if (isCalendarMutationAction(slug)) {
    const eventId = firstString(input.event_id, input.id, input.eventId);
    const calendarId = firstString(input.calendar_id, input.calendarId) || "primary";
    if (!eventId) throw new Error("Cannot identify the Calendar event target.");
    const observed = await opts.fetchRead("GOOGLECALENDAR_EVENTS_GET", {
      calendar_id: calendarId,
      event_id: eventId,
      max_attendees: 1,
    });
    const outer = asRecord(observed);
    if (!outer || outer.successful === false) {
      throw new Error("Could not verify the Calendar event before confirmation.");
    }
    const event = asRecord(outer.data) ?? outer;
    if (event.id !== eventId || event.status === "cancelled") {
      throw new Error("Calendar event does not match or has been cancelled.");
    }
    const etag = firstString(event.etag);
    const startObj = asRecord(event.start);
    const startVal = firstString(startObj?.dateTime, startObj?.date);
    if (!etag || !startVal) {
      throw new Error("Calendar event is missing its start time or etag version.");
    }
    const rawSummary = typeof event.summary === "string" && event.summary.trim() ? event.summary.trim() : "Untitled event";
    const safeSummary = escapeConfirmationText(rawSummary).text || "Untitled event";
    const recurrence = Array.isArray(event.recurrence) ? event.recurrence : [];
    const fingerprint = sha256Hex({
      kind: "calendar_event",
      calendarId,
      id: eventId,
      etag,
      summary: rawSummary,
      start: startVal,
      recurrence,
    });
    const summary = `Calendar event ${codeFence(safeSummary)} starting ${startVal} (etag ${etag})`;
    return { summary, fingerprint };
  }

  throw new Error(`Unsupported target verification action: ${opts.slug}`);
}

export async function reverifyTarget(opts: VerifyTargetOptions, expectedFingerprint: string): Promise<boolean> {
  if (!expectedFingerprint) return false;
  try {
    const current = await verifyDestructiveTarget(opts);
    return current.fingerprint === expectedFingerprint;
  } catch {
    return false;
  }
}
