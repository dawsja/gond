import { parseFragment, type DefaultTreeAdapterTypes } from "parse5";
import { stripInvisibleMailText, visibleMailText } from "./mail-visible.ts";

export const MAX_MAIL_HEADER_CHARS = 300;
export const MAX_MAIL_BODY_CHARS = 8_000;
const HEAD_BODY_CHARS = 6_000;
const TAIL_BODY_CHARS = 2_000;
export const MAX_MAIL_CHECK_BYTES = 32_000;

export const VERIFICATION_HIDDEN =
  "Verification email content is private. For a sign-in code, hand the page to the owner so they can enter it there.";
export const UNCHECKED_HIDDEN =
  "Could not check whether this email is for signing in, so its content is private.";
const UNVERIFIED_BODY = "Gond couldn't verify which text is visible in this email. Its body was withheld.";
const NO_FULL_BODY =
  'This result didn\'t include the email\'s full message, so Gond couldn\'t check which text is visible and its body was withheld. To read it, fetch the message in full: for Gmail, GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID with format "full".';

const EMAIL_CONTENT_FIELDS = new Set([
  "subject",
  "preview",
  "snippet",
  "messagetext",
  "body",
  "bodytext",
  "bodyhtml",
  "html",
  "text",
  "content",
  "payload",
  "parts",
  "data",
  "headers",
]);

const EMAIL_METADATA_FIELDS = new Set([
  "id",
  "messageid",
  "threadid",
  "sender",
  "from",
  "to",
  "recipient",
  "recipients",
  "date",
  "timestamp",
  "messagetimestamp",
  "receivedat",
  "internaldate",
  "labelids",
]);

const EMAIL_METADATA_HEADERS = new Set(["from", "to", "delivered-to", "date", "message-id"]);
const EMAIL_ADDRESS_FIELDS = new Set(["sender", "from", "to", "recipient", "recipients"]);
const EMAIL_ADDRESS_RE = /[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+/;
const JSON_START_RE = /^\s*[\[{]/;
const BASE64_DATA_RE = /^[A-Za-z0-9+/_=-]+$/;
const HTTP_STATUS_REASON_RE = /^http_[1-5]\d\d$/;

const BOUNDED_REASONS = new Set([
  "access_secret",
  "oversized",
  "no_model",
  "timeout",
  "aborted",
  "invalid_response",
  "model_mismatch",
  "network_error",
  "unsupported",
  "check_unavailable",
  "check_failed",
  "visibility_unknown",
]);

export type MailRecord = {
  from: string;
  subject: string;
  text: string;
};

export type MailCheckFn = (
  emails: MailRecord[],
  signal?: AbortSignal,
) => Promise<Array<boolean | string | undefined>>;

export type MailRedactResult<T = unknown> = {
  value: T;
  withheldCount: number;
  reasons: string[];
};

const fieldName = (name: string) => name.replaceAll("_", "").toLowerCase();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

function isTextualMimeType(mimeType: string | undefined): boolean {
  if (!mimeType) return true;
  const base = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!base) return true;
  return base.startsWith("text/") || base.startsWith("multipart/") || base === "message/rfc822";
}

function recordMimeType(record: Record<string, unknown>): string | undefined {
  for (const [key, entry] of Object.entries(record)) {
    if (fieldName(key) === "mimetype" && typeof entry === "string") {
      return entry.trim().toLowerCase();
    }
  }
  return undefined;
}

function extractEmailTextInner(
  value: unknown,
  field: string,
  mimeType: string | undefined,
  seen: WeakSet<object>,
): string {
  if (typeof value === "string") {
    if (field === "data") {
      if (!isTextualMimeType(mimeType)) return "";
      if (BASE64_DATA_RE.test(value)) {
        return Buffer.from(value, "base64url").toString("utf8");
      }
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return "";
    seen.add(value);
    try {
      return value.map((entry) => extractEmailTextInner(entry, field, mimeType, seen)).join("\n");
    } finally {
      seen.delete(value);
    }
  }
  if (!isPlainObject(value)) return "";
  if (seen.has(value)) return "";
  seen.add(value);
  try {
    if (typeof value.name === "string" && typeof value.value === "string") {
      return value.name.toLowerCase() === "subject" ? value.value : "";
    }
    const effectiveMime = recordMimeType(value) ?? mimeType;
    return Object.entries(value)
      .filter(([key]) => EMAIL_CONTENT_FIELDS.has(fieldName(key)))
      .map(([key, entry]) => extractEmailTextInner(entry, fieldName(key), effectiveMime, seen))
      .filter(Boolean)
      .join("\n");
  } finally {
    seen.delete(value);
  }
}

export function extractEmailText(value: unknown): string {
  return extractEmailTextInner(value, "", undefined, new WeakSet());
}

export function mailCheckText(raw: string): string {
  const parts: string[] = [];
  const nodes: DefaultTreeAdapterTypes.Node[] = [parseFragment(raw, { scriptingEnabled: false })];
  while (nodes.length > 0) {
    const node = nodes.pop()!;
    if (node.nodeName === "style" || node.nodeName === "script") continue;
    if ("value" in node && typeof node.value === "string") {
      parts.push(node.value);
    }
    if ("attrs" in node) {
      for (const attr of node.attrs) {
        if (attr.name === "href") parts.push(attr.value);
      }
    }
    if ("content" in node && node.content?.childNodes) {
      for (let i = node.content.childNodes.length - 1; i >= 0; i--) {
        nodes.push(node.content.childNodes[i]!);
      }
    }
    if ("childNodes" in node && node.childNodes) {
      for (let i = node.childNodes.length - 1; i >= 0; i--) {
        nodes.push(node.childNodes[i]!);
      }
    }
  }
  const clean = parts.join(" ").replace(/\s+/g, " ").trim();
  if (clean.length <= MAX_MAIL_BODY_CHARS) return clean;
  return `${clean.slice(0, HEAD_BODY_CHARS)} ... ${clean.slice(-TAIL_BODY_CHARS)}`;
}

export function isOversizedMail(email: MailRecord): boolean {
  return Buffer.byteLength(JSON.stringify({ email }), "utf8") > MAX_MAIL_CHECK_BYTES;
}

export function sanitizeMailReason(raw: unknown): string {
  if (typeof raw === "string") {
    if (BOUNDED_REASONS.has(raw) || HTTP_STATUS_REASON_RE.test(raw)) return raw;
  }
  return "check_failed";
}

export function isHiddenEmail(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const message = (value as { message?: unknown }).message;
  return message === VERIFICATION_HIDDEN || message === UNCHECKED_HIDDEN;
}

export const noMailCheck: MailCheckFn = async (emails) => emails.map(() => "check_unavailable");

function headerValue(headers: Array<{ name: string; value: string }>, name: string): string {
  return headers.find((entry) => entry.name.toLowerCase() === name)?.value ?? "";
}

function fieldValue(record: Record<string, unknown>, names: readonly string[]): string {
  const entry = Object.entries(record).find(([key]) => names.includes(fieldName(key)))?.[1];
  return typeof entry === "string" ? entry : entry === undefined ? "" : safeStringify(entry);
}

function extractHeaders(record: Record<string, unknown>): Array<{ name: string; value: string }> {
  const payload = isPlainObject(record.payload) ? record.payload : undefined;
  const sources = [record.headers, payload?.headers];
  const result: Array<{ name: string; value: string }> = [];
  for (const entries of sources) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (
        isPlainObject(entry) &&
        typeof entry.name === "string" &&
        typeof entry.value === "string"
      ) {
        result.push({ name: entry.name, value: entry.value });
      }
    }
  }
  return result;
}

type MailBody = { text: string | null; html?: boolean };

function mimeBodies(value: unknown, bodies: MailBody[], depth = 0): void {
  if (depth > 32 || !isPlainObject(value) || typeof value.filename === "string" && value.filename) return;
  const type = recordMimeType(value)?.split(";", 1)[0];
  if (type === "text/html" || type === "text/plain") {
    const data = isPlainObject(value.body) ? value.body.data : value.data;
    if (typeof data === "string" && data) {
      const readable = /^[\w+/=-]*$/.test(data) && data.length <= 350_000;
      bodies.push({ text: readable ? Buffer.from(data, "base64url").toString("utf8") : null, html: type === "text/html" ? true : undefined });
    }
  } else if (Array.isArray(value.parts)) {
    for (const part of value.parts) mimeBodies(part, bodies, depth + 1);
  }
}

function messageBody(record: Record<string, unknown>): MailBody | undefined {
  const mime: MailBody[] = [];
  mimeBodies(record.payload, mime);
  mimeBodies(record, mime);
  const html = mime.find((body) => body.html);
  if (html) return html;
  const bodyHtml = fieldValue(record, ["bodyhtml", "html"]);
  if (bodyHtml) return { text: bodyHtml, html: true };
  if (isPlainObject(record.body) && typeof record.body.content === "string") {
    return { text: record.body.content, html: String(record.body.contentType).toLowerCase() === "html" ? true : undefined };
  }
  if (mime.length) return mime[0];
  for (const key of ["body", "bodytext"]) {
    const body = Object.entries(record).find(([name, value]) => fieldName(name) === key && typeof value === "string")?.[1];
    if (typeof body === "string" && body) return { text: body };
  }
  return undefined;
}

const MAIL_CONTAINER_FIELDS = new Set(["type", "iserror", "count", "total", "resultsizeestimate", "nextpagetoken", "nextcursor"]);

function safeMailMetadata(record: Record<string, unknown>, headers: Array<{ name: string; value: string }>, clean: boolean) {
  const safe = Object.fromEntries(Object.entries(record).flatMap<[string, string | number | string[]]>(([key, entry]) => {
    if (!EMAIL_METADATA_FIELDS.has(fieldName(key))) return [];
    if (typeof entry === "string") return [[key, clean ? stripInvisibleMailText(entry) : entry]];
    if (typeof entry === "number") return [[key, entry]];
    if (Array.isArray(entry) && entry.every((item) => typeof item === "string")) {
      return [[key, clean ? entry.map(stripInvisibleMailText) : entry]];
    }
    return [];
  }));
  const metadataHeaders = headers.filter((entry) => EMAIL_METADATA_HEADERS.has(entry.name.toLowerCase()))
    .map(({ name, value }) => ({ name, value: clean ? stripInvisibleMailText(value) : value }));
  return metadataHeaders.length ? { ...safe, headers: metadataHeaders } : safe;
}

export async function redactMailResult<T = unknown>(
  value: T,
  check: MailCheckFn,
  signal?: AbortSignal,
  options: { hideHiddenText?: boolean; requireMailShape?: boolean; skipPrivacy?: boolean } = {},
): Promise<MailRedactResult<T>> {
  const emails: MailRecord[] = [];
  const reasonsSet = new Set<string>();
  let withheldCount = 0;
  const seen = new WeakSet<object>();
  const clean = options.hideHiddenText === true;

  type Checks = Array<boolean | string | undefined>;
  type Render = (checks: Checks) => unknown;

  function prepare(current: unknown): Render {
    if (typeof current === "string" && JSON_START_RE.test(current)) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(current);
      } catch {
        return () => current;
      }
      const before = emails.length;
      const render = prepare(parsed);
      if (emails.length === before) return () => current;
      return (checks) => JSON.stringify(render(checks));
    }
    if (Array.isArray(current)) {
      if (seen.has(current)) return () => current;
      seen.add(current);
      try {
        const children = current.map((entry) => {
          const before = emails.length;
          const render = prepare(entry);
          return { render, carriesMail: emails.length > before };
        });
        const included = clean && children.some((child) => child.carriesMail) ? children.filter((child) => child.carriesMail) : children;
        return (checks) => included.map(({ render }) => render(checks));
      } finally {
        seen.delete(current);
      }
    }
    if (!isPlainObject(current)) return () => current;
    if (seen.has(current)) return () => current;
    seen.add(current);
    try {
      const headers = extractHeaders(current);
      const isMail =
        (clean && options.requireMailShape && Object.entries(current).some(([key, entry]) =>
          /^(?:id|messageid)$/.test(fieldName(key)) && typeof entry === "string" && /^[\w./=+-]+$/.test(entry))) ||
        Object.entries(current).some(
          ([key, entry]) =>
            EMAIL_ADDRESS_FIELDS.has(fieldName(key)) &&
            EMAIL_ADDRESS_RE.test(typeof entry === "string" ? entry : safeStringify(entry)),
        ) ||
        headers.some(
          (entry) =>
            (entry.name.toLowerCase() === "from" || entry.name.toLowerCase() === "to") &&
            EMAIL_ADDRESS_RE.test(entry.value),
        );

      let index: number | undefined;
      let safeText: string | null = null;
      let hasBody = false;
      if (isMail) {
        const candidate = clean ? messageBody(current) : undefined;
        hasBody = candidate !== undefined;
        if (typeof candidate?.text === "string") safeText = visibleMailText(candidate.text, candidate.html);
        const subject = fieldValue(current, ["subject"]) || headerValue(headers, "subject");
        const from = fieldValue(current, ["sender", "from"]) || headerValue(headers, "from");
        const email: MailRecord = {
          from: (clean ? stripInvisibleMailText(from) : from).slice(0, MAX_MAIL_HEADER_CHARS),
          subject: (clean ? stripInvisibleMailText(subject) : subject).slice(0, MAX_MAIL_HEADER_CHARS),
          text: clean ? safeText ?? "" : mailCheckText(extractEmailText(current)),
        };
        index = emails.length;
        emails.push(email);
      }

      if (index !== undefined && clean) {
        const mailIndex = index;
        const base = safeMailMetadata(current, headers, true);
        return (checks) => {
          const verdict = checks[mailIndex];
          if (verdict !== false) {
            withheldCount += 1;
            reasonsSet.add(verdict === true ? "access_secret" : sanitizeMailReason(verdict));
            return { ...base, message: verdict === true ? VERIFICATION_HIDDEN : UNCHECKED_HIDDEN };
          }
          const subject = emails[mailIndex]!.subject;
          if (safeText === null) {
            withheldCount += 1;
            reasonsSet.add("visibility_unknown");
            return { ...base, subject, message: hasBody ? UNVERIFIED_BODY : NO_FULL_BODY };
          }
          return { ...base, subject, body: safeText, messageText: safeText };
        };
      }

      const children = Object.entries(current).map(([key, entry]) => {
        const before = emails.length;
        const render = prepare(entry);
        return { key, entry, render, carriesMail: emails.length > before };
      });
      const included = clean && children.some((child) => child.carriesMail)
        ? children.filter(({ key, entry, carriesMail }) => carriesMail || (MAIL_CONTAINER_FIELDS.has(fieldName(key)) && (typeof entry === "number" || typeof entry === "boolean" || typeof entry === "string" && /^[\w./=+-]+$/.test(entry))))
        : children;

      return (checks) => {
        if (index !== undefined && checks[index] !== false) {
          const safe = Object.fromEntries(
            Object.entries(current).filter(
              ([key, entry]) =>
                EMAIL_METADATA_FIELDS.has(fieldName(key)) &&
                (typeof entry === "string" ||
                  typeof entry === "number" ||
                  (Array.isArray(entry) && entry.every((item) => typeof item === "string"))),
            ),
          );
          const metadataHeaders = headers
            .filter((entry) => EMAIL_METADATA_HEADERS.has(entry.name.toLowerCase()))
            .map(({ name, value: headerVal }) => ({ name, value: headerVal }));

          withheldCount += 1;
          const verdict = checks[index];
          if (verdict === true) {
            reasonsSet.add("access_secret");
          } else {
            reasonsSet.add(verdict === undefined ? "invalid_response" : sanitizeMailReason(verdict));
          }

          return {
            ...safe,
            ...(metadataHeaders.length > 0 ? { headers: metadataHeaders } : {}),
            message: verdict === true ? VERIFICATION_HIDDEN : UNCHECKED_HIDDEN,
          };
        }
        return Object.fromEntries(included.map(({ key, render }) => [key, render(checks)]));
      };
    } finally {
      seen.delete(current);
    }
  }

  const render = prepare(value);
  if (clean && options.requireMailShape && emails.length === 0) {
    const hasUnknownContent = (entry: unknown): boolean => {
      if (entry === null || entry === undefined) return false;
      if (Array.isArray(entry)) return entry.some(hasUnknownContent);
      if (typeof entry === "object") return Object.values(entry).some(hasUnknownContent);
      return typeof entry === "string" && Boolean(entry.trim());
    };
    if (hasUnknownContent(value)) {
      return { value: { message: UNVERIFIED_BODY } as T, withheldCount: 1, reasons: ["visibility_unknown"] };
    }
  }
  const checks: Checks = new Array(emails.length);

  if (options.skipPrivacy) checks.fill(false);
  else if (emails.length > 0) {
    const checkableIndices: number[] = [];
    const checkableEmails: MailRecord[] = [];
    for (let i = 0; i < emails.length; i++) {
      const email = emails[i]!;
      if (isOversizedMail(email)) {
        checks[i] = "oversized";
      } else {
        checkableIndices.push(i);
        checkableEmails.push(email);
      }
    }

    if (checkableEmails.length > 0) {
      let verdicts: Checks;
      try {
        verdicts = await check(checkableEmails, signal);
      } catch {
        const fallbackReason = signal?.aborted ? "aborted" : "check_failed";
        verdicts = checkableEmails.map(() => fallbackReason);
      }
      for (let i = 0; i < checkableIndices.length; i++) {
        checks[checkableIndices[i]!] = Array.isArray(verdicts) ? verdicts[i] : undefined;
      }
    }
  }

  const redacted = render(checks) as T;
  return {
    value: redacted,
    withheldCount,
    reasons: [...reasonsSet],
  };
}
