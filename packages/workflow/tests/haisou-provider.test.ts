import { describe, expect, it } from "vitest";
import { HaisouResourceProvider } from "../src/haisou-provider.js";
import type { HaisouFetchJson } from "../src/haisou-provider.js";

function okResponse(items: unknown[]) {
  return { ok: true, requestId: "oa_test", data: { items, pagination: { page: 1, pageSize: 100, total: items.length } } };
}

function provider(fetchJson: HaisouFetchJson, extra?: { allowedTypes?: readonly ("115" | "quark" | "uc" | "tianyi" | "123" | "guangya" | "magnet" | "manual")[] }) {
  return new HaisouResourceProvider({
    apiKey: "test_token",
    fetchJson,
    now: () => "2026-10-26T00:00:00.000Z",
    ...(extra?.allowedTypes ? { allowedTypes: extra.allowedTypes } : {}),
  });
}

describe("HaisouResourceProvider", () => {
  it("asks for exactly the platforms this drive can transfer", async () => {
    let body: Record<string, unknown> = {};
    const p = provider(
      async (_u, init) => {
        body = JSON.parse(init.body);
        return okResponse([]);
      },
      { allowedTypes: ["115", "magnet"] },
    );
    await p.search({ keyword: "琅琊榜" });
    // magnet is a link kind, not a platform — it must not be sent.
    expect(body).toEqual({ query: "琅琊榜", platforms: ["115"], page: 1, pageSize: 100, searchIn: "title" });
  });

  it("omits platforms when the drive is unrestricted", async () => {
    let body: Record<string, unknown> = {};
    const p = provider(async (_u, init) => {
      body = JSON.parse(init.body);
      return okResponse([]);
    });
    await p.search({ keyword: "琅琊榜" });
    expect(body).not.toHaveProperty("platforms");
  });

  it("sends the key only in the Bearer header", async () => {
    let seenUrl = "";
    let seenBody = "";
    const p = provider(async (url, init) => {
      seenUrl = url;
      expect(init.headers.Authorization).toBe("Bearer test_token");
      seenBody = init.body;
      return okResponse([]);
    });
    await p.search({ keyword: "沙丘" });
    expect(seenUrl).toBe("https://haisou.cc/api/open/v1/search");
    expect(seenBody).not.toContain("test_token");
  });

  it("maps the official API shape into candidates (shareUrl + sharePwd + size)", async () => {
    const p = provider(async () => okResponse([
      {
        hsid: "gTK4CPenhs", platform: "quark", platformName: "夸克网盘",
        title: "沙丘", highlightedTitle: '<span class="highlight">沙丘</span>',
        shareUrl: "https://pan.quark.cn/s/d22117a6ffc3", shareCode: "d22117a6ffc3",
        sharePwd: "", indexedAt: 1700000000, fileCount: 3, sizeBytes: 28940407989,
      },
    ]));
    const snap = await p.search({ keyword: "沙丘" });
    expect(snap.provider).toBe("haisou");
    expect(snap.candidates).toHaveLength(1);
    const c = snap.candidates[0]!;
    expect(c.type).toBe("quark");
    expect(c.title).toBe("沙丘");
    expect(c.providerPayload["url"]).toBe("https://pan.quark.cn/s/d22117a6ffc3");
    expect(c.providerPayload["sizeBytes"]).toBe(28940407989);
    // The source has no ISO timestamp; keep it empty rather than inventing one.
    expect(c.providerPayload["datetime"]).toBe("");
    expect(c.providerPayload["indexedAt"]).toBe(1700000000);
  });

  it("strips the <span class=highlight> markup out of the title", async () => {
    const p = provider(async () => okResponse([
      { platform: "115", title: 'a <span class="highlight">沙丘</span> b', shareUrl: "https://115.com/s/abc123", sharePwd: "x1y2" },
    ]));
    const snap = await p.search({ keyword: "沙丘" });
    expect(snap.candidates[0]!.title).toBe("a 沙丘 b");
    expect(snap.candidates[0]!.providerPayload["password"]).toBe("x1y2");
  });

  it("keeps guangya — the platform the official docs don't list but the API serves", async () => {
    const p = provider(async () => okResponse([
      {
        platform: "guangya", title: "沙丘 (1984)",
        shareUrl: "https://www.guangyapan.com/s/1961038051308896266_al17ELaa58LSIYXK",
        shareCode: "1961038051308896266_al17ELaa58LSIYXK", sharePwd: "", fileCount: 1, sizeBytes: 86517323575,
      },
    ]));
    const snap = await p.search({ keyword: "沙丘" });
    expect(snap.candidates).toHaveLength(1);
    expect(snap.candidates[0]!.type).toBe("guangya");
  });

  it("drops platforms this product cannot transfer (xunlei/ali/baidu/yidong…)", async () => {
    const p = provider(async () => okResponse([
      { platform: "xunlei", title: "a", shareUrl: "https://pan.xunlei.com/s/VP4r_ok9Ynpf94_bk17AdwsiA" },
      { platform: "ali", title: "b", shareUrl: "https://www.alipan.com/s/TxDxkWUMcnx" },
      { platform: "baidu", title: "c", shareUrl: "https://pan.baidu.com/s/1VV0f0Cb596Eh3wkSgO1kdQ" },
      { platform: "yidong", title: "d", shareUrl: "https://yun.139.com/shareweb/#/w/i/2wFGYbx5gYgi7" },
      { platform: "quark", title: "keep", shareUrl: "https://pan.quark.cn/s/keepme" },
    ]));
    const snap = await p.search({ keyword: "x" });
    expect(snap.candidates.map((c) => c.providerPayload["url"])).toEqual(["https://pan.quark.cn/s/keepme"]);
  });

  it("validates the URL shape, not just the declared platform (lookalike host)", async () => {
    // Declares quark but points at an attacker host: PanSou's classifier rejects
    // it, and this provider must reject it the same way.
    const p = provider(async () => okResponse([
      { platform: "quark", title: "evil", shareUrl: "https://evil.example.com/pan.quark.cn/s/abc" },
      { platform: "uc", title: "evil-uc", shareUrl: "https://attacker.com/drive.uc.cn/s/x" },
    ]));
    const snap = await p.search({ keyword: "x" });
    expect(snap.candidates).toHaveLength(0);
  });

  it("honours allowedTypes (a 115-only drive must not get quark candidates)", async () => {
    const p = provider(
      async () => okResponse([
        { platform: "quark", title: "q", shareUrl: "https://pan.quark.cn/s/aaa" },
        { platform: "115", title: "1", shareUrl: "https://115.com/s/bbb" },
      ]),
      { allowedTypes: ["115"] },
    );
    const snap = await p.search({ keyword: "x" });
    expect(snap.candidates.map((c) => c.type)).toEqual(["115"]);
  });

  it("reports insufficient points as an unhealthy source", async () => {
    const p = provider(async () => ({ ok: false, error: { code: "insufficient_balance" } }));
    const snap = await p.search({ keyword: "沙丘" });
    expect(snap.candidates).toHaveLength(0);
    expect(snap.sourceHealth?.status).toBe("unreachable");
    expect(snap.sourceHealth?.unhealthySources).toContain("haisou");
  });

  it.each([
    ["missing items", { ok: true, data: {} }],
    ["string code", { code: "0", result: { items: [] } }],
    ["null body", null],
    ["unexpected shape", { data: [] }],
  ])("treats a malformed upstream body as unreachable (%s)", async (_label, body) => {
    const p = provider(async () => body);
    const snap = await p.search({ keyword: "沙丘" });
    expect(snap.sourceHealth?.status).toBe("unreachable");
  });

  it("still treats a genuine ok:true with zero items as healthy", async () => {
    const p = provider(async () => okResponse([]));
    const snap = await p.search({ keyword: "沙丘" });
    expect(snap.candidates).toHaveLength(0);
    // No health field = healthy by the port's backwards-compatible reading.
    expect(snap.sourceHealth).toBeUndefined();
  });

  it("reports sourceHealth=unreachable when the upstream throws", async () => {
    const p = provider(async () => { throw new Error("ECONNREFUSED"); });
    const snap = await p.search({ keyword: "沙丘" });
    expect(snap.sourceHealth?.status).toBe("unreachable");
  });

  // Live finding (2026-10-27): spending the free 100 calls makes every subsequent
  // request answer code 1005 for the rest of the UTC day. Without a breaker each
  // keyword on each drive costs a doomed round-trip.
  it("never forwards an old iDataRiver key to Haisou", async () => {
    let calls = 0;
    const p = new HaisouResourceProvider({ apiKey: "idr_old", fetchJson: async () => { calls++; } });
    expect((await p.search({ keyword: "example" })).sourceHealth?.status).toBe("unreachable");
    expect(calls).toBe(0);
  });

  it("does not spend points on magnet-only searches", async () => {
    const p = provider(async () => { throw new Error("unexpected request"); }, { allowedTypes: ["magnet"] });
    expect((await p.search({ keyword: "example" })).sourceHealth).toBeUndefined();
  });

  it("does not call the network at all when no apikey is configured", async () => {
    let called = false;
    const p = new HaisouResourceProvider({
      apiKey: "",
      fetchJson: async () => { called = true; return okResponse([]); },
    });
    const snap = await p.search({ keyword: "沙丘" });
    expect(called).toBe(false);
    expect(snap.sourceHealth?.status).toBe("unreachable");
  });

  it("gives per-run snapshot ids so a re-acquisition never collides on the PK", async () => {
    const p = provider(async () => okResponse([]));
    const a = await p.search({ keyword: "沙丘", workflowRunId: "run-1" });
    const b = await p.search({ keyword: "沙丘", workflowRunId: "run-2" });
    expect(a.id).not.toBe(b.id);
    // Same keyword, no run: still keyword-specific (empty results must not share one id).
    const c = await p.search({ keyword: "沙丘" });
    const d = await p.search({ keyword: "繁花" });
    expect(c.id).not.toBe(d.id);
  });
});
