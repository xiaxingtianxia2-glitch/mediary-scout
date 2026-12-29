import { createHash } from "node:crypto";
import type { ResourceCandidate, ResourceSnapshot, ResourceType } from "./domain.js";
import type { ResourceProvider } from "./ports.js";
import { normalizeResourceType } from "./pansou-provider.js";
import {
  classifySourceFailure,
  mergeSourceHealth,
  type SourceHealth,
} from "./resource-source-health.js";

const ENDPOINT = "https://haisou.cc/api/open/v1/search";

export interface HaisouFetchJson {
  (url: string, init: { method: "POST"; headers: Record<string, string>; body: string; timeoutMs?: number }): Promise<unknown>;
}

export interface HaisouResourceProviderOptions {
  apiKey: string;
  /** 只保留这些类型的候选（与 PanSou/Prowlarr 的 allowedTypes 同义）。 */
  allowedTypes?: readonly ResourceType[];
  fetchJson?: HaisouFetchJson;
  now?: () => string;
}

/** 海搜 的 platform 值直接喂给 PanSou 那个分类器（URL 形状也会校验），
 *  两处共用一套判定 —— 复制一份映射表就会出现「PanSou 剔掉的仿冒域名，海搜
 *  这条路放进来」这种漂移。不在分类器覆盖范围内的盘（移动/联通/蓝奏/微云/
 *  城通）返回 null，直接丢弃：留成 unknown 只会让 agent 拿到一批永远转不了
 *  的候选。 */
const ALL_PLATFORMS = ["quark", "uc", "115", "tianyi", "123", "guangya"] as const;

const DEFAULT_TIMEOUT_MS = 15_000;

export class HaisouResourceProvider implements ResourceProvider {
  private readonly apiKey: string;
  private readonly allowedTypes: readonly ResourceType[] | undefined;
  private readonly fetchJson: HaisouFetchJson;
  private readonly now: () => string;

  constructor(options: HaisouResourceProviderOptions) {
    this.apiKey = options.apiKey.trim();
    this.allowedTypes = options.allowedTypes;
    this.fetchJson = options.fetchJson ?? defaultFetchJson;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  async search(input: { keyword: string; workflowRunId?: string }): Promise<ResourceSnapshot> {
    const keyword = input.keyword.trim();
    const snapshotId = scopedId("haisou", keyword, input.workflowRunId);

    if (!this.apiKey || this.apiKey.startsWith("idr_")) {
      // 没配 key 和「源挂了」是两回事：这是配置缺失，别让 agent 去重搜。
      return emptySnapshot(snapshotId, keyword, this.now(), {
        status: "unreachable",
        source: "haisou",
      });
    }
    if (!keyword) {
      return emptySnapshot(snapshotId, keyword, this.now());
    }

    // Map what this drive can actually transfer onto haisou's platform ids.
    // `magnet` is a link kind, not a 光鸭 platform, so it contributes nothing here.
    const platformFilter = (() => {
      if (!this.allowedTypes) return {};
      const wanted = this.allowedTypes.filter((t) =>
        (ALL_PLATFORMS as readonly string[]).includes(t),
      );
      return wanted.length > 0 ? { platforms: wanted } : {};
    })();

    // A successful search costs API points. Skip drives without a supported platform.
    if (this.allowedTypes && !platformFilter.platforms) {
      return emptySnapshot(snapshotId, keyword, this.now());
    }
    let raw: unknown;
    try {
      raw = await this.fetchJson(ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify({
          query: keyword,
          searchIn: "title",
          ...platformFilter,
          page: 1,
          pageSize: 100,
        }),
        timeoutMs: DEFAULT_TIMEOUT_MS,
      });
    } catch (error) {
      return emptySnapshot(snapshotId, keyword, this.now(), {
        status: classifySourceFailure(error),
        source: "haisou",
      });
    }

    const envelope = asRecord(raw);
    const items = asRecord(envelope["data"])["items"];
    if (envelope["ok"] !== true || !Array.isArray(items)) {
      return emptySnapshot(snapshotId, keyword, this.now(), {
        status: "unreachable",
        source: "haisou",
      });
    }

    const candidates: ResourceCandidate[] = [];
    let index = 0;
    for (const item of items) {
      const row = asRecord(item);
      const platform = stringValue(row["platform"]).toLowerCase();
      if (!ALL_PLATFORMS.includes(platform as (typeof ALL_PLATFORMS)[number])) continue;
      const url = stringValue(row["shareUrl"]);
      if (!url) continue;
      // Trust the URL shape over the declared platform, exactly like PanSou does.
      const type = normalizeResourceType(platform, url);
      if (!type) continue;
      if (this.allowedTypes && !this.allowedTypes.includes(type)) continue;
      candidates.push({
        id: `${snapshotId}:${index}`,
        snapshotId,
        index,
        title: stripHighlight(stringValue(row["title"]) || stringValue(row["highlightedTitle"])),
        type,
        source: "haisou",
        providerPayload: {
          url,
          password: stringValue(row["sharePwd"]),
          datetime: "", // indexedAt is the indexing time, not the publication time.
          indexedAt: numberValue(row["indexedAt"]),
          rawType: platform,
          fileCount: numberValue(row["fileCount"]),
          sizeBytes: numberValue(row["sizeBytes"]),
        },
      });
      index += 1;
    }

    return {
      id: snapshotId,
      provider: "haisou",
      keyword,
      candidates,
      createdAt: this.now(),
    };
  }
}

/** 标题里带 `<span class="highlight">` 高亮，去掉标签但保留文字。 */
function stripHighlight(text: string): string {
  return text.replace(/<[^>]*>/g, "").trim();
}

function emptySnapshot(
  id: string,
  keyword: string,
  createdAt: string,
  health?: SourceHealth,
): ResourceSnapshot {
  const snapshot: ResourceSnapshot = { id, provider: "haisou", keyword, candidates: [], createdAt };
  if (health) {
    snapshot.sourceHealth = mergeSourceHealth([health]);
  }
  return snapshot;
}

/** 与 PanSou 同款的 run 级 id：同一个关键词在不同 run 里必须得到不同快照 id，
 *  否则第二次获取会撞 resource_snapshots 的主键。 */
function scopedId(provider: string, keyword: string, workflowRunId?: string): string {
  const hash = createHash("sha256").update(`${provider}:${keyword}`).digest("hex").slice(0, 16);
  return workflowRunId ? `${workflowRunId}:${hash}` : `${provider}-${hash}`;
}

async function defaultFetchJson(
  url: string,
  init: { method: "POST"; headers: Record<string, string>; body: string; timeoutMs?: number },
): Promise<unknown> {
  const response = await fetch(url, {
    method: init.method,
    redirect: "error",
    headers: init.headers,
    body: init.body,
    signal: AbortSignal.timeout(init.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`haisou upstream HTTP ${response.status}`);
  }
  return response.json();
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function numberValue(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
