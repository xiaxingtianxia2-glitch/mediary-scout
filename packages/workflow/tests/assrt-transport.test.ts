import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { request, agent } = vi.hoisted(() => ({ request: vi.fn(), agent: vi.fn() }));
vi.mock("undici", () => ({
  ProxyAgent: class {
    constructor(options: unknown) { agent(options); }
    request = request;
    async destroy() {}
  },
}));
const proxy = "http://127.0.0.1:8800";
const url = "https://api.assrt.net/v1/sub/search?token=fixture&q=test";
const reset = new TypeError("connection", { cause: { code: "ECONNRESET" } });
const normal = vi.fn();
const dns = (data: string) => ({ statusCode: 200, body: { json: async () => ({
  Status: 0, Answer: [{ type: 1, name: "api.assrt.net.", data, TTL: 30 }],
}) } });
const hit = { statusCode: 200, body: { text: async () => '{"status":0}' } };
beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.stubEnv("https_proxy", proxy);
  vi.stubGlobal("fetch", normal.mockRejectedValue(reset));
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers(); });

it("retains the hostname and TLS verification, caches by TTL and keeps credentials out of DNS", async () => {
  vi.useFakeTimers();
  const { fetchAssrt } = await import("../src/assrt-transport.js");
  const signal = new AbortController().signal;
  request.mockResolvedValueOnce(dns("1.1.1.1")).mockResolvedValueOnce(hit).mockResolvedValueOnce(hit)
    .mockResolvedValueOnce(dns("8.8.8.8")).mockResolvedValueOnce(hit);
  expect(await (await fetchAssrt(url, signal)).json()).toEqual({ status: 0 });
  await fetchAssrt("https://api.assrt.net/v1/sub/detail?id=1&token=fixture", signal);
  expect(request).toHaveBeenCalledTimes(3);
  expect(request.mock.calls[0]![0].path).toBe("/dns-query?name=api.assrt.net&type=A");
  expect(request.mock.calls[1]![0]).toMatchObject({ origin: "https://1.1.1.1", headers: { host: "api.assrt.net" } });
  expect(agent.mock.calls[1]![0]).toMatchObject({ uri: proxy, requestTls: { servername: "api.assrt.net", rejectUnauthorized: true } });
  vi.advanceTimersByTime(31000);
  await fetchAssrt(url, signal);
  expect(request.mock.calls[4]![0].origin).toBe("https://8.8.8.8");
});

it("rejects private addresses and tries the secondary resolver without sending a token", async () => {
  const { fetchAssrt } = await import("../src/assrt-transport.js");
  request.mockResolvedValueOnce(dns("127.0.0.1")).mockResolvedValueOnce(dns("192.168.0.1"));
  await expect(fetchAssrt(url, new AbortController().signal)).rejects.toThrow("DNS");
  expect(request.mock.calls.map(([o]) => o.origin)).toEqual(["https://cloudflare-dns.com", "https://dns.google"]);
  expect(JSON.stringify(request.mock.calls)).not.toContain("fixture");
});

it("never retries HTTP errors, quota replies, cancellations, certificate errors or unrelated destinations", async () => {
  const { fetchAssrt } = await import("../src/assrt-transport.js");
  const signal = new AbortController().signal;
  for (const status of [200, 400, 401, 403, 429, 503]) {
    normal.mockResolvedValueOnce(Response.json({ status: 30900 }, { status }));
    expect((await fetchAssrt(url, signal)).status).toBe(status);
  }
  normal.mockRejectedValueOnce(new TypeError("certificate", { cause: { code: "ERR_TLS_CERT_ALTNAME_INVALID" } }));
  await expect(fetchAssrt(url, signal)).rejects.toThrow("certificate");
  await expect(fetchAssrt(url, AbortSignal.abort())).rejects.toThrow();
  await expect(fetchAssrt("https://other.invalid/v1/sub/search", signal)).rejects.toThrow("endpoint");
  vi.stubEnv("https_proxy", "http://localhost:9999");
  await expect(fetchAssrt(url, signal)).rejects.toBe(reset);
  expect(request).not.toHaveBeenCalled();
});

it("pins QuickQ downloads to public DNS answers and keeps the SubDL key out of DNS", async () => {
  const { proxySubtitleFile } = await import("../src/assrt-transport.js");
  const target = new URL("https://dl.subdl.com/sample.zip?api_key=fixture");
  const signal = new AbortController().signal;
  request.mockResolvedValueOnce({ statusCode: 200, body: { json: async () => ({ Status: 0, Answer: [
    { type: 5, name: "dl.subdl.com.", data: "files.example." },
    { type: 1, name: "files.example.", data: "1.1.1.1", TTL: 15 },
  ] }) } }).mockResolvedValueOnce({ statusCode: 200, headers: {}, body: { arrayBuffer: async () => new Uint8Array([1,2]) } });
  expect((await proxySubtitleFile(target, 64, signal))?.body.length).toBe(2);
  expect(request.mock.calls[0]![0].path).toBe("/dns-query?name=dl.subdl.com&type=A");
  expect(request.mock.calls[1]![0]).toMatchObject({ origin: "https://1.1.1.1", headers: {host:"dl.subdl.com"} });
  for (const url of ["http://dl.subdl.com/a", "https://dl.subdl.com.evil.test/a", "https://127.0.0.1/a"]) {
    expect(await proxySubtitleFile(new URL(url), 64, signal)).toBeUndefined();
  }
  expect(request).toHaveBeenCalledTimes(2);
});
