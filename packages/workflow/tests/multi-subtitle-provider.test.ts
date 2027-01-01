import { afterEach, describe, expect, it, vi } from "vitest";
import { AssrtSubtitleProvider, SubtitleSourceHttpError } from "../src/subtitle-provider.js";
import { SubdlSubtitleProvider, sanitizeSubdlExternalPath } from "../src/subdl-provider.js";
import { CompositeSubtitleProvider, hasAnySubtitleSource } from "../src/multi-subtitle-provider.js";

describe("SubdlSubtitleProvider", () => {
  it("queries both ZH and ZH_BG, forwards season/episode numbers, and rejects unsafe paths", async () => {
    const requestedUrls: string[] = [];
    const provider = new SubdlSubtitleProvider({
      apiKey: "subdl-test-key",
      tmdbId: 66732,
      mediaType: "tv",
      seasonNumber: 4,
      episodeNumber: 1,
      fetchJson: async (url) => {
        requestedUrls.push(url);
        return {
          status: true,
          subtitles: [
            {
              release_name: "Stranger.Things.S04E01.2160p.WEB-DL.CHS.ENG",
              lang: "ZH_BG",
              author: "SubTeam",
              url: "/subtitle/12345-67890.zip",
            },
            {
              release_name: "Malicious.Path.Attack",
              lang: "ZH",
              url: "//evil.example/payload.zip",
            },
          ],
        };
      },
    });

    const candidates = await provider.search("怪奇物语");
    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0]).toContain("tmdb_id=66732");
    expect(requestedUrls[0]).toContain("languages=ZH%2CZH_BG");
    expect(requestedUrls[0]).toContain("season_number=4");
    expect(requestedUrls[0]).toContain("episode_number=1");
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.source).toBe("subdl");
    expect(candidates[0]!.externalId).toBe("/subtitle/12345-67890.zip");

    const files = await provider.detail(candidates[0]!.id);
    expect(files).toEqual([
      { filename: "12345-67890.zip", url: "https://dl.subdl.com/subtitle/12345-67890.zip?api_key=subdl-test-key" },
    ]);

    expect(sanitizeSubdlExternalPath("/subtitle/ok.zip")).toBe("/subtitle/ok.zip");
    expect(sanitizeSubdlExternalPath("https://evil.com/x.zip")).toBeNull();
    expect(sanitizeSubdlExternalPath("/subtitle/../etc/passwd")).toBeNull();
    expect(sanitizeSubdlExternalPath("/subtitle/%2e%2e/evil")).toBeNull();
    expect(sanitizeSubdlExternalPath("/admin/secret")).toBeNull();
    expect(sanitizeSubdlExternalPath("https://evil.example/subtitle/1.zip")).toBeNull();
    expect(sanitizeSubdlExternalPath("https://dl.subdl.com/subtitle/12345.zip")).toBe("/subtitle/12345.zip");
  });

  it("skips keyword fallback and reports rate_limited on HTTP 429 from TMDB lookup", async () => {
    const requestedUrls: string[] = [];
    const issues: Array<string | undefined> = [];
    const provider = new SubdlSubtitleProvider({
      apiKey: "subdl-test-key",
      tmdbId: 66732,
      mediaType: "movie",
      fetchJson: async (url) => {
        requestedUrls.push(url);
        throw new SubtitleSourceHttpError(429);
      },
    });

    const candidates = await provider.search("怪奇物语", (issue) => issues.push(issue));
    expect(candidates).toEqual([]);
    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0]).toContain("tmdb_id=66732");
    expect(issues).toEqual(["rate_limited"]);
  });
});

describe("AssrtSubtitleProvider signal forwarding", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("forwards caller AbortSignal to default fetcher and reports failure without throwing", async () => {
    const controller = new AbortController();
    let seenSignal: AbortSignal | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      seenSignal = init?.signal ?? undefined;
      return new Response(JSON.stringify({ status: 0, sub: { subs: [] } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const provider = new AssrtSubtitleProvider({ token: "tok", signal: controller.signal });
    await provider.search("测试");
    expect(seenSignal).toBeDefined();
    expect(seenSignal!.aborted).toBe(false);
    controller.abort(new DOMException("cancelled", "AbortError"));
    expect(seenSignal!.aborted).toBe(true);
  });
});

describe("CompositeSubtitleProvider", () => {
  it("merges assrt and SubDL, isolates errors, and routes synthetic IDs without leaking", async () => {
    expect(hasAnySubtitleSource({})).toBe(false);
    expect(hasAnySubtitleSource({ assrtToken: "t" })).toBe(true);
    expect(hasAnySubtitleSource({ subdlApiKey: "k" })).toBe(true);

    const assrt = new AssrtSubtitleProvider({
      token: "t",
      fetchJson: async () => {
        throw new Error("assrt temporary outage");
      },
    });
    const subdl = new SubdlSubtitleProvider({
      apiKey: "k",
      fetchJson: async () => ({
        status: true,
        subtitles: [{ release_name: "Interstellar.CHS", lang: "ZH", url: "/subtitle/inter.zip" }],
      }),
    });

    const composite = new CompositeSubtitleProvider({ assrt, subdl });
    const results = await composite.search("星际穿越");
    expect(results.map((r) => r.source)).toEqual(["subdl"]);

    const subdlItem = results[0]!;
    expect(composite.resolveCandidateSource(subdlItem.id)).toBe("subdl");
    expect(await composite.detail(subdlItem.id)).toEqual([
      { filename: "inter.zip", url: "https://dl.subdl.com/subtitle/inter.zip?api_key=k" },
    ]);

    // Uncached synthetic Xunlei / SubDL IDs must never fall through to assrt.net
    let assrtCalled = false;
    const coldComposite = new CompositeSubtitleProvider({
      assrt: new AssrtSubtitleProvider({
        token: "t",
        fetchJson: async () => {
          assrtCalled = true;
          return { status: 0, sub: { subs: [] } };
        },
      }),
    });
    expect(await coldComposite.detail(1_500_000_123)).toEqual([]);
    expect(await coldComposite.detail(2_000_000_123)).toEqual([]);
    expect(assrtCalled).toBe(false);
  });
});

it("strips SubDL API parameters before caching or presenting candidates and uses only the configured key", async () => {
  const path = "/subtitle/93344-1829527.zip";
  const provider = new SubdlSubtitleProvider({ apiKey: "local-key", fetchJson: async () => ({
    status: true, subtitles: [path, path + "?api_key=remote-key", "https://dl.subdl.com" + path + "?api_key=second"].map(url => ({ url })),
  }) });
  const results = await provider.search("浪潮");
  expect(results).toHaveLength(1);
  expect(results[0]?.externalId).toBe(path);
  expect(JSON.stringify(results)).not.toContain("key");
  expect(sanitizeSubdlExternalPath(path + "?api_key=remote-key")).toBe(path);
  expect(sanitizeSubdlExternalPath("https://dl.subdl.com" + path + "?api_key=remote-key")).toBe(path);
  expect(await provider.detailByExternalId(path)).toEqual([{ filename: "93344-1829527.zip", url: "https://dl.subdl.com" + path + "?api_key=local-key" }]);
  expect(await provider.detailByExternalId(path + "?api_key=injected")).toEqual([]);
  for (const bad of ["?next=evil", "?api_key=a&api_key=b", "?api_key=a#frag", "?api_key=a&next=x", "?api_key="]) {
    expect(sanitizeSubdlExternalPath(path + bad)).toBeNull();
  }
  for (const bad of ["https://evil.test", "https://user@dl.subdl.com", "https://dl.subdl.com/../x", "//dl.subdl.com"]) {
    expect(sanitizeSubdlExternalPath(bad + path + "?api_key=x")).toBeNull();
  }
});

it("keeps legacy ASSRT fileid packages even when VobSub metadata hides SRT files", async () => {
  const fetchJson = vi.fn(async (url: string) => url.includes("/sub/detail") ?
    { status: 0, sub: { subs: [{ id: 123456, filelist: [{ f: "movie.srt", url: "https://example.org/movie.srt" }] }] } } :
    { status: 0, sub: { subs: [
      { fileid: "123456", video_chinese_name: "影片名 (1961)/外文名", m_lang: "英&nbsp;繁", m_subtype: "VobSub", videoname: "R3" },
      { id: 123457, fileid: "123456", native_name: "标准条目" },
    ] } });
  const provider = new AssrtSubtitleProvider({ token: "fixture-token", fetchJson });
  const warn = vi.fn();
  const rows = await provider.search("影片名", warn);
  expect(rows).toMatchObject([{ id: 123456, title: "影片名 (1961) (VobSub)", lang: "英 繁" }, { id: 123457 }]);
  expect(warn).not.toHaveBeenCalled();
  expect(await provider.detail(rows[0]!.id)).toMatchObject([{ filename: "movie.srt" }]);
  expect(new URL(fetchJson.mock.calls[1]![0]).searchParams.get("id")).toBe("123456");
});

it("ignores unsafe legacy identifiers and protects source credentials", async () => {
  const provider = new AssrtSubtitleProvider({ token: "fixture-token", fetchJson: async () => ({
    status: 0, sub: { subs: [
      ...["0", "-1", "42abc", "1e3", "3000000001", "3.5", " 123"].map(fileid => ({ fileid })),
      { fileid: "123", m_title: "fixture-token", m_lang: "fixture-token", sub_name: "name.srt" },
    ] },
  }) });
  const warn = vi.fn();
  const rows = await provider.search("test", warn);
  expect(rows.map(x => x.id)).toEqual([123]);
  expect(JSON.stringify(rows)).not.toContain("fixture-token");
  expect(warn).toHaveBeenCalledWith("source_failed", "assrt", "missing_id");
});
