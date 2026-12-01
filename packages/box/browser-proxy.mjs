import { lookup } from "node:dns/promises";
import { createServer, request } from "node:http";
import { connect, isIP } from "node:net";

function parseIpv4(ip) {
  if (isIP(ip) !== 4) return null;
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return parts;
}

function isPublicIpv4Parts(a, b, c) {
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

function parseIpv6Groups(ip) {
  if (isIP(ip) !== 6) return null;
  let normalized;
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

export function isPublicIp(ip) {
  const clean = String(ip ?? "").trim().replace(/^\[|\]$/g, "");
  const v4 = parseIpv4(clean);
  if (v4) return isPublicIpv4Parts(v4[0], v4[1], v4[2]);
  const groups = parseIpv6Groups(clean);
  if (!groups) return false;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) return false;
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

function ipv4ToInt(parts) {
  return (((parts[0] << 24) >>> 0) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function ipv6ToBigInt(groups) {
  let out = 0n;
  for (const g of groups) out = (out << 16n) | BigInt(g);
  return out;
}

function matchesCidr(ip, cidr) {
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

function normalizeHost(raw) {
  return String(raw ?? "").trim().replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
}

export function envAllowlist() {
  return (process.env.GOND_ALLOW_PRIVATE_HOSTS ?? "")
    .split(/[\s,]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function isHostAllowed(host, allowlist = []) {
  if (!allowlist.length) return false;
  const target = normalizeHost(host);
  if (!target) return false;
  const targetV6 = parseIpv6Groups(target);
  for (const rawEntry of allowlist) {
    const entry = String(rawEntry ?? "").trim();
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

export function browserUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("A valid HTTP or HTTPS URL is required.");
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
    throw new Error("Website addresses must use HTTP or HTTPS without embedded credentials.");
  }
  return url;
}

const systemResolver = (host) => lookup(host, { all: true, verbatim: true });

async function resolveVerifiedAddress(hostname, resolver, allowlist, privateNetwork) {
  const host = hostname.replace(/^\[|\]$/g, "");
  if (!host) throw new Error("Destination host is required.");
  const literalFamily = isIP(host);
  const addresses = literalFamily ? [{ address: host, family: literalFamily }] : await resolver(host);
  if (!addresses.length) throw new Error("Destination host could not be resolved.");
  if (!privateNetwork && !isHostAllowed(host, allowlist)) {
    if (addresses.some((item) => !isPublicIp(item.address) && !isHostAllowed(item.address, allowlist))) {
      throw new Error("Private network destinations are blocked.");
    }
  }
  return addresses[0].address;
}

export function createBrowserProxy(options = {}) {
  const resolver = options.resolver ?? systemResolver;
  const privateNetwork = options.privateNetwork === true;
  const getAllowlist = () => (options.allowlist !== undefined ? options.allowlist : envAllowlist());
  const destination = (url) => resolveVerifiedAddress(url.hostname, resolver, getAllowlist(), privateNetwork);
  let server;
  let pending;
  let disposed = false;
  const sockets = new Set();
  const track = (socket) => {
    if (sockets.has(socket)) return;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
  };

  function url() {
    if (disposed) return Promise.reject(new Error("The browser proxy has stopped."));
    pending ??= new Promise((resolve, reject) => {
      server = createServer(async (incoming, outgoing) => {
        try {
          const targetUrl = browserUrl(incoming.url ?? "");
          if (targetUrl.protocol !== "http:") throw new Error("Invalid proxy request.");
          const headers = { ...incoming.headers, host: targetUrl.host };
          delete headers["proxy-authorization"];
          delete headers["proxy-connection"];
          const upstream = request(
            {
              host: await destination(targetUrl),
              port: targetUrl.port || 80,
              method: incoming.method,
              path: targetUrl.pathname + targetUrl.search,
              headers,
            },
            (response) => {
              outgoing.writeHead(response.statusCode ?? 502, response.headers);
              response.pipe(outgoing);
            },
          );
          upstream.on("socket", track);
          upstream.on("error", () => {
            if (!outgoing.headersSent) outgoing.writeHead(502);
            outgoing.end();
          });
          incoming.pipe(upstream);
        } catch {
          if (!outgoing.headersSent) outgoing.writeHead(400);
          outgoing.end("Invalid browser request.");
        }
      });

      server.on("connect", async (incoming, socket, head) => {
        try {
          const targetUrl = browserUrl(`https://${incoming.url}`);
          if (targetUrl.pathname !== "/" || targetUrl.search || targetUrl.hash) throw new Error("Invalid CONNECT target.");
          const upstream = connect({
            host: await destination(targetUrl),
            port: Number(targetUrl.port || 443),
          });
          track(upstream);
          upstream.on("close", () => {
            if (!upstream.readableEnded) socket.destroy();
          });
          upstream.on("connect", () => {
            socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
            if (head.length) upstream.write(head);
            upstream.pipe(socket);
            socket.pipe(upstream);
          });
          upstream.on("error", () => socket.destroy());
          socket.on("error", () => upstream.destroy());
          socket.on("close", () => upstream.destroy());
        } catch {
          socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        }
      });

      server.on("connection", track);

      server.on("upgrade", async (incoming, socket, head) => {
        try {
          const targetUrl = browserUrl(incoming.url ?? "");
          if (targetUrl.protocol !== "http:") throw new Error("Invalid upgrade target.");
          const headers = { ...incoming.headers, host: targetUrl.host };
          delete headers["proxy-authorization"];
          delete headers["proxy-connection"];
          const upstream = request({
            host: await destination(targetUrl),
            port: targetUrl.port || 80,
            method: incoming.method,
            path: targetUrl.pathname + targetUrl.search,
            headers,
          });
          upstream.on("socket", track);
          upstream.on("error", () => socket.destroy());
          upstream.on("response", (response) => {
            socket.end(`HTTP/1.1 ${response.statusCode ?? 502} ${response.statusMessage ?? "Bad Gateway"}\r\nConnection: close\r\n\r\n`);
            response.resume();
          });
          upstream.on("upgrade", (response, remote, remoteHead) => {
            const rawHeaders = response.rawHeaders
              .flatMap((value, index, values) => (index % 2 === 0 ? [`${value}: ${values[index + 1]}\r\n`] : []))
              .join("");
            socket.write(`HTTP/1.1 ${response.statusCode ?? 101} ${response.statusMessage ?? "Switching Protocols"}\r\n${rawHeaders}\r\n`);
            if (remoteHead.length) socket.write(remoteHead);
            if (head.length) remote.write(head);
            remote.on("error", () => socket.destroy());
            socket.on("error", () => remote.destroy());
            socket.on("close", () => remote.destroy());
            remote.pipe(socket).pipe(remote);
          });
          upstream.end();
        } catch {
          socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        }
      });

      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (!address || typeof address === "string") return reject(new Error("Browser proxy could not start."));
        server.unref();
        resolve(`http://127.0.0.1:${address.port}`);
      });
    });
    return pending;
  }

  return {
    url,
    async dispose() {
      disposed = true;
      await pending?.catch(() => undefined);
      for (const socket of sockets) socket.destroy();
      if (server?.listening) {
        await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
      }
    },
  };
}
