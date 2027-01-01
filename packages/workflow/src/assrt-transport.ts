import { isIPv4 } from "node:net";
import { ProxyAgent } from "undici";
import { isPrivateOrReservedIp } from "./safe-url.js";

const host = "api.assrt.net";
const resolvers = [
  "https://cloudflare-dns.com/dns-query",
  "https://dns.google/resolve",
];
const connectionFailures = new Set([
  "ENOTFOUND", "EAI_AGAIN", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT",
  "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET",
]);
const addresses = new Map<string, { ip: string; expires: number; proxy: string }>();

async function resolveAddress(proxy: string, signal: AbortSignal, host = "api.assrt.net"): Promise<string> {
  const cached = addresses.get(host);
  if (cached && cached.proxy === proxy && cached.expires > Date.now()) return cached.ip;
  const dispatcher = new ProxyAgent({ uri: proxy, maxResponseSize: 32768 });
  try {
    for (const resolver of resolvers) {
      signal.throwIfAborted();
      try {
        const { body, statusCode } = await dispatcher.request({
          origin: new URL(resolver).origin, method: "GET",
          path: new URL(resolver).pathname + "?name=" + host + "&type=A",
          headers: { accept: "application/dns-json" },
          signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
        });
        if (statusCode !== 200) { await body.dump(); continue; }
        const data = await body.json() as { Status?: number; Answer?: {
          name: string; type: number; data: string; TTL: number;
        }[] };
        if (data.Status !== 0 || !Array.isArray(data.Answer)) continue;
        const names = new Set([host, host + "."]);
        for (const row of data.Answer) {
          if (row?.type === 5 && names.has(row.name) && typeof row.data === "string") {
            names.add(row.data.replace(/\.$/, ""));
            names.add(row.data.replace(/\.$/, "") + ".");
          }
        }
        const answer = data.Answer.find(row => row?.type === 1 &&
          names.has(row.name) && typeof row.data === "string" &&
          isIPv4(row.data) && !isPrivateOrReservedIp(row.data));
        if (!answer) continue;
        const ttl = Number.isFinite(answer.TTL) ? Math.min(300, Math.max(0, answer.TTL)) : 0;
        addresses.set(host, { ip: answer.data, expires: Date.now() + ttl * 1000, proxy });
        return answer.data;
      } catch { signal.throwIfAborted(); }
    }
    throw new Error("ASSRT DNS lookup failed", { cause: { code: "ENOTFOUND" } });
  } finally { await dispatcher.destroy(); }
}

// Only the CONNECT destination changes. TLS SNI, certificate validation and HTTP
// Host stay bound to ASSRT. The dispatcher is scoped to this single request.
export async function fetchAssrt(url: string, signal: AbortSignal): Promise<Response> {
  const target = new URL(url);
  if (target.origin !== "https://" + host || target.username || target.password ||
      !["/v1/sub/search", "/v1/sub/detail"].includes(target.pathname)) throw new Error("Invalid ASSRT endpoint");
  const proxy = process.env.https_proxy || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.HTTP_PROXY;
  const enabled = !!proxy && /^http:\/\/(127\.0\.0\.1|localhost):8800\/?$/i.test(proxy);
  const timeout = enabled ? AbortSignal.timeout(4500) : undefined;
  try {
    return await fetch(url, { method: "GET", redirect: "error", headers: { Accept: "application/json" },
      signal: timeout ? AbortSignal.any([signal, timeout]) : signal });
  } catch (error) {
    signal.throwIfAborted();
    const cause = error instanceof Error ? error.cause : null;
    const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
    if (!enabled || (!timeout?.aborted && !(typeof code === "string" && connectionFailures.has(code)))) throw error;
  }

  const ip = await resolveAddress(proxy, signal);
  const dispatcher = new ProxyAgent({ uri: proxy, requestTls: { servername: host, rejectUnauthorized: true },
    maxResponseSize: 2 * 1024 * 1024 });
  try {
    const { body, statusCode } = await dispatcher.request({
      origin: "https://" + ip, path: target.pathname + target.search, method: "GET",
      headers: { host, accept: "application/json", "accept-encoding": "identity" }, signal,
    });
    if (statusCode !== 200) {
      await body.dump();
      return new Response(null, { status: statusCode });
    }
    return new Response(await body.text(), { headers: { "content-type": "application/json" } });
  } catch (error) {
    addresses.delete(host);
    throw error;
  } finally { await dispatcher.destroy(); }
}

// Only route the known providers' download hosts through the local desktop proxy.
// A response redirect is handled by the caller's normal URL and hop checks.
export async function proxySubtitleFile(target: URL, maxBytes: number, signal: AbortSignal) {
  const proxy = process.env.https_proxy || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.HTTP_PROXY;
  if (!proxy || !/^http:\/\/(127\.0\.0\.1|localhost):8800\/?$/i.test(proxy) ||
      target.port || target.username || target.password ||
      !(target.origin === "https://dl.subdl.com" ||
        /^(?:file\d{1,2}\.)?assrt\.net$/.test(target.hostname) && ["https:", "http:"].includes(target.protocol))) return;
  const host = target.hostname;
  const ip = await resolveAddress(proxy, signal, host);
  const dispatcher = new ProxyAgent({ uri: proxy, maxResponseSize: maxBytes,
    requestTls: { servername: host, rejectUnauthorized: true } });
  try {
    const { statusCode: status, headers, body } = await dispatcher.request({
      origin: target.protocol + "//" + ip, path: target.pathname + target.search, method: "GET",
      headers: { host, "user-agent": "MediaryScout/1.0", "accept-encoding": "identity" }, signal,
    });
    const location = typeof headers.location === "string" ? headers.location : null;
    const contentEncoding = headers["content-encoding"];
    if (status !== 200) {
      await body.dump();
      if (status >= 300 && status < 400 && location) return { status, location, contentEncoding: undefined, body: Buffer.alloc(0) };
      throw new Error("LOCAL_SUBTITLE_DOWNLOAD_FAILED: upstream returned HTTP " + status);
    }
    const bytes = Buffer.from(await body.arrayBuffer());
    if (bytes.length > maxBytes) throw new Error("LOCAL_SUBTITLE_DOWNLOAD_FAILED: oversized response");
    return { status, location: null, contentEncoding: Array.isArray(contentEncoding) ? contentEncoding[0] : contentEncoding, body: bytes };
  } catch (error) {
    addresses.delete(host);
    throw error;
  } finally { await dispatcher.destroy(); }
}
