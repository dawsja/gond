import { lookup } from "node:dns/promises";
import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";

export type AddressResolver = (host: string) => Promise<Array<{ address: string; family: number }>>;

const DEFAULT_PROTOCOLS: readonly string[] = ["http:", "https:"];
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function parseIpv4(ip: string): [number, number, number, number] | null {
  if (isIP(ip) !== 4) return null;
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return [parts[0]!, parts[1]!, parts[2]!, parts[3]!];
}

function isPublicIpv4Parts(a: number, b: number, c: number): boolean {
  return !(
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && ((b === 0 && (c === 0 || c === 2)) || b === 168 || (b === 88 && c === 99))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113)
  );
}

function parseIpv6Groups(ip: string): number[] | null {
  if (isIP(ip) !== 6) return null;
  let normalized: string;
  try {
    normalized = new URL(`http://[${ip}]`).hostname.slice(1, -1).toLowerCase();
  } catch {
    return null;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 1) return null;
  const full = [...left, ...Array.from({ length: Math.max(0, missing) }, () => "0"), ...right];
  if (full.length !== 8) return null;
  const groups = full.map((part) => Number.parseInt(part, 16));
  if (groups.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null;
  return groups;
}

export function isPublicIp(ip: string): boolean {
  const clean = ip.trim().replace(/^\[|\]$/g, "");
  const v4 = parseIpv4(clean);
  if (v4) return isPublicIpv4Parts(v4[0], v4[1], v4[2]);
  const groups = parseIpv6Groups(clean);
  if (!groups) return false;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [number, number, number, number, number, number, number, number];
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return false;
  }
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isPublicIpv4Parts(g6 >> 8, g6 & 0xff, g7 >> 8);
  }
  if ((g0 & 0xe000) !== 0x2000) return false;
  if (g0 === 0x2002) return false;
  if (g0 === 0x2001 && (g1 === 0x0000 || g1 === 0x0db8 || (g1 === 0x0002 && g2 === 0x0000) || (g1 & 0xfff0) === 0x0010 || (g1 & 0xfff0) === 0x0020)) {
    return false;
  }
  if (g0 === 0x3fff && (g1 & 0xf000) === 0x0000) return false;
  return true;
}

function ipv4ToInt(parts: [number, number, number, number]): number {
  return (((parts[0] << 24) >>> 0) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function ipv6ToBigInt(groups: number[]): bigint {
  let out = 0n;
  for (const g of groups) out = (out << 16n) | BigInt(g);
  return out;
}

function matchesCidr(ip: string, cidr: string): boolean {
  const slash = cidr.lastIndexOf("/");
  if (slash <= 0) return false;
  const base = cidr.slice(0, slash).trim().replace(/^\[|\]$/g, "");
  const prefix = Number(cidr.slice(slash + 1).trim());
  if (!Number.isInteger(prefix) || prefix < 0) return false;
  const ipV4 = parseIpv4(ip);
  const baseV4 = parseIpv4(base);
  if (ipV4 && baseV4) {
    if (prefix > 32) return false;
    if (prefix === 0) return true;
    const mask = (0xffffffff << (32 - prefix)) >>> 0;
    return (ipv4ToInt(ipV4) & mask) === (ipv4ToInt(baseV4) & mask);
  }
  const ipV6 = parseIpv6Groups(ip);
  const baseV6 = parseIpv6Groups(base);
  if (ipV6 && baseV6) {
    if (prefix > 128) return false;
    if (prefix === 0) return true;
    const shift = BigInt(128 - prefix);
    return (ipv6ToBigInt(ipV6) >> shift) === (ipv6ToBigInt(baseV6) >> shift);
  }
  return false;
}

function normalizeHost(raw: string): string {
  return raw.trim().replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
}

export function envPrivateAllowlist(): string[] {
  const raw = process.env.GOND_ALLOW_PRIVATE_HOSTS ?? "";
  return raw
    .split(/[\s,]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function isHostAllowed(host: string, allowlist?: string[]): boolean {
  const entries = allowlist ?? [];
  if (!entries.length) return false;
  const target = normalizeHost(host);
  if (!target) return false;
  const targetV6 = parseIpv6Groups(target);
  for (const rawEntry of entries) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    if (entry.includes("/")) {
      if (matchesCidr(target, entry)) return true;
      continue;
    }
    const cleanEntry = normalizeHost(entry);
    if (!cleanEntry) continue;
    if (cleanEntry.startsWith("*.")) {
      const suffix = cleanEntry.slice(1);
      if (target.length > suffix.length && target.endsWith(suffix)) return true;
      continue;
    }
    if (target === cleanEntry) return true;
    if (targetV6) {
      const entryV6 = parseIpv6Groups(cleanEntry);
      if (entryV6 && ipv6ToBigInt(targetV6) === ipv6ToBigInt(entryV6)) return true;
    }
  }
  return false;
}

const systemResolver: AddressResolver = (host) => lookup(host, { all: true, verbatim: true });

export interface AssertPublicUrlOptions {
  allowlist?: string[];
  resolver?: AddressResolver;
  protocols?: readonly string[];
}

export async function assertPublicUrl(
  rawUrl: string,
  opts?: AssertPublicUrlOptions,
): Promise<{ url: URL; address: string; family: 4 | 6 }> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("A valid HTTP or HTTPS URL is required.");
  }
  const protocols = opts?.protocols ?? DEFAULT_PROTOCOLS;
  if (!protocols.includes(url.protocol)) {
    throw new Error(`Protocol ${url.protocol} is not allowed.`);
  }
  if (url.username || url.password) {
    throw new Error("URLs with embedded credentials are not allowed.");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!host) throw new Error("URL host is required.");
  const allowlist = opts?.allowlist ?? envPrivateAllowlist();
  const hostAllowed = isHostAllowed(host, allowlist);
  const literalFamily = isIP(host);
  const resolver = opts?.resolver ?? systemResolver;
  const addresses = literalFamily
    ? [{ address: host, family: literalFamily }]
    : await resolver(host);
  if (!addresses.length) {
    throw new Error("Could not resolve destination host.");
  }
  if (!hostAllowed && addresses.some((entry) => !isPublicIp(entry.address) && !isHostAllowed(entry.address, allowlist))) {
    throw new Error("Private network destinations are blocked.");
  }
  const chosen = addresses[0]!;
  return { url, address: chosen.address, family: chosen.family === 6 ? 6 : 4 };
}

async function readBodyBuffer(body: RequestInit["body"]): Promise<Buffer | null> {
  if (body === null || body === undefined) return null;
  if (typeof body === "string") return Buffer.from(body);
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof URLSearchParams) return Buffer.from(body.toString());
  if (body instanceof Blob) return Buffer.from(await body.arrayBuffer());
  if (body instanceof ReadableStream) {
    const chunks: Uint8Array[] = [];
    const reader = body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
    return Buffer.concat(chunks);
  }
  return Buffer.from(String(body));
}

function incomingToResponse(res: IncomingMessage, finalUrl: string, signal?: AbortSignal): Response {
  const headers = new Headers();
  const raw = res.rawHeaders ?? [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    try {
      headers.append(raw[i]!, raw[i + 1]!);
    } catch {
      continue;
    }
  }
  const status = res.statusCode ?? 502;
  const statusText = res.statusMessage ?? "";
  let response: Response;
  if (NULL_BODY_STATUSES.has(status)) {
    res.resume();
    response = new Response(null, { status, statusText, headers });
  } else {
    let closed = false;
    let controller: ReadableStreamDefaultController<Uint8Array>;
    const finish = () => {
      if (closed) return false;
      closed = true;
      signal?.removeEventListener("abort", onAbort);
      return true;
    };
    const onAbort = () => {
      if (finish()) controller.error(signal?.reason);
      res.destroy();
    };
    const stream = new ReadableStream<Uint8Array>({
      start(body) {
        controller = body;
        res.on("data", (chunk: Buffer | Uint8Array | string) => {
          if (closed) return;
          const bytes = typeof chunk === "string" ? Buffer.from(chunk) : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
          controller.enqueue(bytes);
          if ((controller.desiredSize ?? 0) <= 0) res.pause();
        });
        res.on("end", () => {
          if (finish()) controller.close();
        });
        res.on("error", (err) => {
          if (finish()) controller.error(err);
        });
        res.on("close", () => {
          if (finish()) controller.error(new Error("The response closed before it finished."));
        });
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      },
      pull() {
        res.resume();
      },
      cancel() {
        finish();
        res.destroy();
      },
    });
    response = new Response(stream, { status, statusText, headers });
  }
  try {
    Object.defineProperty(response, "url", { value: finalUrl, configurable: true });
  } catch {
    return response;
  }
  return response;
}

function sendPinnedRequest(
  url: URL,
  address: string,
  family: 4 | 6,
  method: string,
  headers: Headers,
  body: Buffer | null,
  signal?: AbortSignal,
): Promise<IncomingMessage> {
  const isHttps = url.protocol === "https:";
  const transport = isHttps ? https : http;
  const rawHost = url.hostname.replace(/^\[|\]$/g, "");
  const port = url.port ? Number(url.port) : isHttps ? 443 : 80;
  const outHeaders: Record<string, string> = {};
  headers.forEach((value, key) => {
    outHeaders[key] = value;
  });
  outHeaders.host = url.host;
  if (body && !headers.has("content-length")) {
    outHeaders["content-length"] = String(body.byteLength);
  }
  const pinnedLookup: LookupFunction = (_hostname, options, callback) => {
    if (typeof options === "function") {
      (options as (err: NodeJS.ErrnoException | null, addr: string, fam: number) => void)(null, address, family);
      return;
    }
    if (options && typeof options === "object" && options.all) {
      callback(null, [{ address, family }] as unknown as string, family);
      return;
    }
    callback(null, address, family);
  };
  return new Promise<IncomingMessage>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
      return;
    }
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const req = transport.request(
      {
        hostname: rawHost,
        port,
        path: `${url.pathname}${url.search}`,
        method,
        headers: outHeaders,
        agent: false,
        lookup: pinnedLookup,
        ...(isHttps && !isIP(rawHost) ? { servername: rawHost } : {}),
      },
      (res) => finish(() => resolve(res)),
    );
    const onAbort = () => {
      const reason = signal?.reason ?? new DOMException("The operation was aborted.", "AbortError");
      req.destroy(reason instanceof Error ? reason : new Error(String(reason)));
      finish(() => reject(reason));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    req.on("error", (err) => finish(() => reject(err)));
    if (body) req.end(body);
    else req.end();
  });
}

export type PinnedFetchInit = RequestInit & {
  allowlist?: string[];
  maxRedirects?: number;
  timeoutMs?: number;
  resolver?: AddressResolver;
  protocols?: readonly string[];
};

export async function pinnedFetch(rawUrl: string, init?: PinnedFetchInit): Promise<Response> {
  const maxRedirects = init?.maxRedirects ?? 5;
  const redirectMode = init?.redirect ?? "follow";
  const signals: AbortSignal[] = [];
  if (init?.signal) signals.push(init.signal);
  if (typeof init?.timeoutMs === "number" && init.timeoutMs > 0) {
    signals.push(AbortSignal.timeout(init.timeoutMs));
  }
  const combinedSignal = signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);
  let method = (init?.method ?? "GET").toUpperCase();
  let body = await readBodyBuffer(init?.body);
  const headers = new Headers(init?.headers);
  let currentUrl = rawUrl;
  let previousOrigin: string | null = null;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const { url, address, family } = await assertPublicUrl(currentUrl, {
      allowlist: init?.allowlist,
      resolver: init?.resolver,
      protocols: init?.protocols,
    });
    if (previousOrigin !== null && previousOrigin !== url.origin) {
      headers.delete("authorization");
      headers.delete("cookie");
      headers.delete("proxy-authorization");
    }
    previousOrigin = url.origin;
    const incoming = await sendPinnedRequest(url, address, family, method, headers, body, combinedSignal);
    const status = incoming.statusCode ?? 502;
    const location = incoming.headers.location;
    if (REDIRECT_STATUSES.has(status) && location) {
      if (redirectMode === "manual") {
        return incomingToResponse(incoming, url.href, combinedSignal);
      }
      incoming.destroy();
      if (redirectMode === "error") {
        throw new Error("Redirect is not allowed.");
      }
      if (hop === maxRedirects) {
        throw new Error("Too many redirects.");
      }
      currentUrl = new URL(location, url).href;
      if (status === 303 || ((status === 301 || status === 302) && method === "POST")) {
        method = "GET";
        body = null;
        headers.delete("content-length");
        headers.delete("content-type");
      }
      continue;
    }
    return incomingToResponse(incoming, url.href, combinedSignal);
  }
  throw new Error("Too many redirects.");
}
