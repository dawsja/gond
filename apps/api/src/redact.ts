export const MAX_LOG_LINE = 4_000;

const TOKEN_PATTERNS = [
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-(?:ant-|or-|proj-)?[A-Za-z0-9_-]{12,}/g,
  /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}\b/g,
  /\bxai-[A-Za-z0-9]{16,}\b/g,
  /\bak_[A-Za-z0-9_-]{16,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{12,}\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
];

const LONG_SECRET = 8;

// Characters that draw nothing: a value split by them still reads as itself on a page or a screen.
const INVISIBLE = /[\p{Cf}\u115f\u1160\u3164\uffa0]/gu;
const HAS_INVISIBLE = /[\p{Cf}\u115f\u1160\u3164\uffa0]/u;

const REDACTED = "[redacted]";

const SECRET_FIELD_NAMES = [
  "password",
  "passwd",
  "pwd",
  "passphrase",
  "secret",
  "clientsecret",
  "authorization",
  "proxyauthorization",
  "cookie",
  "setcookie",
  "apikey",
  "xapikey",
  "xauthtoken",
  "xcsrftoken",
  "csrftoken",
  "session",
  "sessionid",
  "sessiontoken",
  "accesskey",
  "privatekey",
  "signingkey",
  "masterkey",
  "vaultkey",
  "token",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "bottoken",
  "credential",
  "credentials",
  "otp",
  "otpcode",
  "verificationcode",
  "totp",
  "totpsecret",
  "cvv",
  "cvc",
  "pan",
  "cardnumber",
  "ssn",
  "socialsecurity",
];

const SECRET_KEY_EXACT = new RegExp(`^(?:${SECRET_FIELD_NAMES.join("|")})$`, "i");
const SECRET_KEY_SUFFIX = new RegExp(
  `(?:${SECRET_FIELD_NAMES.map((name) => `${name.length < 5 ? "(?:^|_)" : ""}${name.split("").join("_*")}`).join("|")})$`,
  "i",
);

const FIELD_CHAR = String.raw`[\p{L}\p{N}_.$-]`;
const FIELD_IDENTIFIER = new RegExp(`^${FIELD_CHAR}+$`, "u");
const ASSIGNMENT_PREFIX = new RegExp(String.raw`((["']?)(?<!${FIELD_CHAR})(${FIELD_CHAR}+)\2\s*[:=]\s*)`, "gu");
const ASSIGNMENT_VALUE = /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[^\s,;}&]+/y;

const PEM_BEGIN = /-----BEGIN [^-]*PRIVATE KEY-----/g;
const BEARER_TOKEN = /\bBearer\s+[A-Za-z0-9+/_.=:~-]{8,}/gi;
const BASIC_TOKEN = /\bBasic\s+([A-Za-z0-9+/_.=:-]+)/gi;
const PRIVATE_HEADER = /\b(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token)\s*:\s*[^\r\n]+/gi;
const PRIVATE_QUERY =
  /([?&#](?:access_token|refresh_token|id_token|token|sig|signature|key|apikey|api_key|secret|password|x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature|x-goog-credential)=)[^\s&"'<>]*/gi;
const PRIVATE_USERINFO = /(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi;

interface Span {
  start: number;
  end: number;
  replacement: string;
}

export function isSecretField(key: string): boolean {
  if (SECRET_KEY_EXACT.test(key.replace(/[^a-z0-9]/gi, ""))) return true;
  return (
    FIELD_IDENTIFIER.test(key) &&
    SECRET_KEY_SUFFIX.test(
      key
        .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1_$2")
        .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1_$2")
        .replace(/[^a-z0-9]/gi, "_"),
    )
  );
}

function validBasicToken(token: string): boolean {
  if (token.length < 4) return false;
  const decoded = Buffer.from(token, "base64");
  const encoded = decoded.toString("base64");
  return decoded.includes(58) && (token === encoded || token === encoded.replace(/=+$/u, ""));
}

function pushSpan(spans: Span[], start: number, end: number, replacement: string): void {
  if (end <= start || spans.length >= 4096) return;
  spans.push({ start, end, replacement });
}

function renderSpans(input: string, spans: Span[], fallbackReplacement: string): string {
  if (!spans.length) return input;
  const merged: Span[] = [];
  for (const span of [...spans].sort((a, b) => a.start - b.start || b.end - a.end)) {
    const previous = merged.at(-1);
    if (!previous || span.start >= previous.end) {
      merged.push({ ...span });
    } else {
      previous.end = Math.max(previous.end, span.end);
      if (previous.replacement !== span.replacement) previous.replacement = fallbackReplacement;
    }
  }
  let out = "";
  let cursor = 0;
  for (const span of merged) {
    out += input.slice(cursor, span.start) + span.replacement;
    cursor = span.end;
  }
  return out + input.slice(cursor);
}

function collectPatternSpans(input: string, spans: Span[], replacement: string): void {
  let keyEnd = 0;
  const pem = new RegExp(PEM_BEGIN.source, "g");
  for (let match = pem.exec(input); match; match = pem.exec(input)) {
    if (match.index < keyEnd) continue;
    const bodyStart = match.index + match[0].length;
    const endMarker = match[0].replace("-----BEGIN ", "-----END ");
    const end = input.indexOf(endMarker, bodyStart);
    const nested = input.indexOf("-----BEGIN ", bodyStart);
    keyEnd = end >= 0 && (nested < 0 || nested > end) ? end + endMarker.length : input.length;
    pushSpan(spans, match.index, keyEnd, replacement);
  }
  const addWhole = (pattern: RegExp) => {
    const re = new RegExp(pattern.source, pattern.flags);
    for (let match = re.exec(input); match; match = re.exec(input)) {
      pushSpan(spans, match.index, match.index + match[0].length, replacement);
      if (!match[0].length) re.lastIndex++;
    }
  };
  const addSuffix = (pattern: RegExp, trailing = 0) => {
    const re = new RegExp(pattern.source, pattern.flags);
    for (let match = re.exec(input); match; match = re.exec(input)) {
      pushSpan(spans, match.index + match[1]!.length, match.index + match[0].length - trailing, replacement);
      if (!match[0].length) re.lastIndex++;
    }
  };
  addWhole(BEARER_TOKEN);
  const basic = new RegExp(BASIC_TOKEN.source, BASIC_TOKEN.flags);
  for (let match = basic.exec(input); match; match = basic.exec(input)) {
    if (validBasicToken(match[1]!)) pushSpan(spans, match.index, match.index + match[0].length, replacement);
  }
  addWhole(PRIVATE_HEADER);
  for (const token of TOKEN_PATTERNS) addWhole(token);
  addSuffix(PRIVATE_QUERY);
  addSuffix(PRIVATE_USERINFO, 1);

  const prefix = new RegExp(ASSIGNMENT_PREFIX.source, ASSIGNMENT_PREFIX.flags);
  const value = new RegExp(ASSIGNMENT_VALUE.source, ASSIGNMENT_VALUE.flags);
  for (let match = prefix.exec(input); match; match = prefix.exec(input)) {
    if (!isSecretField(match[3]!)) continue;
    value.lastIndex = prefix.lastIndex;
    const found = value.exec(input);
    if (!found) continue;
    const rawVal = found[0];
    if (rawVal === "***" || rawVal === REDACTED || rawVal === `"${REDACTED}"` || rawVal === `"***"`) {
      prefix.lastIndex = value.lastIndex;
      continue;
    }
    const quoted = (rawVal.startsWith('"') && rawVal.endsWith('"')) || (rawVal.startsWith("'") && rawVal.endsWith("'"));
    pushSpan(spans, found.index, value.lastIndex, quoted ? `"${replacement}"` : replacement);
    prefix.lastIndex = value.lastIndex;
  }
}

function expandSecretVariants(secrets: readonly (string | null | undefined)[], minLen = LONG_SECRET): string[] {
  const unique = new Set<string>();
  for (const raw of secrets) {
    if (typeof raw !== "string") continue;
    for (const candidate of [raw, raw.trim()]) {
      if (candidate.length < minLen) continue;
      unique.add(candidate);
      try {
        const encoded = encodeURIComponent(candidate);
        if (encoded.length >= minLen) unique.add(encoded);
      } catch {
        continue;
      }
    }
  }
  return [...unique].sort((a, b) => b.length - a.length);
}

function scrubWithSecrets(
  input: string,
  knownVariants: string[],
  shortPatterns: RegExp[],
  replacement: string,
): string {
  let out = input;
  for (const secret of knownVariants) {
    if (out.includes(secret)) out = out.split(secret).join(replacement);
  }
  for (const pattern of shortPatterns) {
    out = out.replace(pattern, replacement);
  }
  const spans: Span[] = [];
  collectPatternSpans(out, spans, replacement);
  return renderSpans(out, spans, replacement);
}

export function redactSecretText(text: string, extraSecrets?: readonly (string | null | undefined)[]): string {
  const known = expandSecretVariants(extraSecrets ?? []);
  const hide = (input: string) => scrubWithSecrets(input, known, [], REDACTED);
  let out = hide(text);
  if (HAS_INVISIBLE.test(out)) {
    const bare = out.replace(INVISIBLE, "");
    const hidden = hide(bare);
    if (hidden !== bare) out = hidden;
  }
  return out;
}

export function withoutSecretKeys(value: unknown, extraSecrets?: readonly (string | null | undefined)[]): unknown {
  const known = expandSecretVariants(extraSecrets ?? []);
  const hideText = (text: string) => {
    const hide = (input: string) => scrubWithSecrets(input, known, [], REDACTED);
    let out = hide(text);
    if (HAS_INVISIBLE.test(out)) {
      const bare = out.replace(INVISIBLE, "");
      const hidden = hide(bare);
      if (hidden !== bare) out = hidden;
    }
    return out;
  };
  const seen = new WeakSet<object>();
  function visit(item: unknown, depth: number): unknown {
    if (depth > 12) return "[truncated]";
    if (typeof item === "string") {
      const trimmed = item.trim();
      if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
        if (trimmed.length < 64_000) {
          try {
            const parsed = JSON.parse(trimmed);
            if (parsed && typeof parsed === "object") {
              return JSON.stringify(visit(parsed, depth + 1));
            }
          } catch {
            return hideText(item);
          }
        }
      }
      return hideText(item);
    }
    if (item === null || typeof item !== "object") return item;
    if (seen.has(item)) return "[circular]";
    seen.add(item);
    if (Buffer.isBuffer(item) || item instanceof Uint8Array) return "[binary omitted]";
    if (item instanceof Date) return Number.isFinite(item.getTime()) ? item.toISOString() : null;
    if (Array.isArray(item)) {
      if (item.length > 1 && typeof item[0] === "string" && isSecretField(item[0])) {
        return [hideText(item[0]), REDACTED];
      }
      return item.map((entry) => visit(entry, depth + 1));
    }
    const obj = item as Record<string, unknown>;
    const namedSecret = "name" in obj && typeof obj.name === "string" && isSecretField(obj.name);
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(obj)) {
      out[hideText(key)] = isSecretField(key) || (namedSecret && key === "value") ? REDACTED : visit(entry, depth + 1);
    }
    return out;
  }
  return visit(value, 0);
}

/**
 * `short` also hides values from that length up to `LONG_SECRET`, as whole tokens only, so a
 * four-digit PIN never blanks part of a longer number. Off by default: a short value matches
 * ordinary words too often for every log line and reply.
 */
export function createRedactor(secrets: readonly (string | null | undefined)[], maxLength = MAX_LOG_LINE, options: { short?: number } = {}) {
  const values = secrets.filter((secret): secret is string => Boolean(secret)).sort((a, b) => b.length - a.length);
  const known = expandSecretVariants(values, LONG_SECRET);
  const floor = options.short;
  const short = floor === undefined ? [] : values.filter((secret) => secret.length >= floor && secret.length < LONG_SECRET).map((secret) => new RegExp(`(?<![\\p{L}\\p{N}])${escape(secret)}(?![\\p{L}\\p{N}])`, "gu"));
  const hide = (text: string) => scrubWithSecrets(text, known, short, "***");
  return (line: string) => {
    let out = hide(line);
    // A value with invisible characters between its digits is read once more without them; the text
    // keeps them otherwise, since an emoji is built with them too.
    if (HAS_INVISIBLE.test(out)) {
      const bare = out.replace(INVISIBLE, "");
      const hidden = hide(bare);
      if (hidden !== bare) out = hidden;
    }
    return out.length > maxLength ? `${out.slice(0, maxLength)}…` : out;
  };
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
