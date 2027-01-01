import { safeSubtitleLabel, subtitleRelease, type SubtitleHints } from "@media-track/workflow/sync";
import { withSubtitleReceipt } from "../../../../lib/subtitle-receipt";
import { subtitleSearchResponse } from "../../../../lib/subtitle-stream";
import { displayHit, subtitleSecrets } from "../../../../lib/sync/subtitle-delegation";
import {
  exactSubtitleTarget, localSubtitleConfig, searchSubtitleSources, subtitleCapabilities, subtitleError, subtitleTracks,
} from "../../../../lib/subtitle-service";
import { managedFor, mediaSignal, subtitleRoot, wakeProgressSync } from "../../../../lib/sync/v2-access";
import { connection, NextResponse, type NextRequest } from "next/server";
import {
  CONNECTOR_SYNTHETIC_MAX_ID,
  CONNECTOR_SYNTHETIC_MIN_ID,
  SUBDL_SYNTHETIC_MIN_ID,
  SUBDL_SYNTHETIC_MAX_ID,
  XUNLEI_SYNTHETIC_MIN_ID,
  XUNLEI_SYNTHETIC_MAX_ID,
  createSubtitleProviderFromConfig,
  ingestAssrtSubtitlePackage,
  type AssrtCandidate,
  type SubtitleCandidateSource,
} from "@media-track/workflow";
import {
  BodyTooLargeError, delegatedSubtitleResponse, isSameOriginMutation, subtitleDenial, subtitleRequestFailure,
  SUBTITLE_NO_STORE,
  parseAllowedSeasons,
  parsePositiveInt,
  parseSeasonNumber,
  parseSubtitleMediaType,
  readBoundedBodyBytes,
  requireSubtitleApiAuth,
  serializeLocalSubtitle,
} from "../../../../lib/subtitle-api-auth";
import { movieIdentity, reviewMovieLabels, type FilmIdentity } from "../../../../lib/subtitle-film-match";
import { getAccountScopedSettings, resolveJevJudge, getWorkflowRepository } from "../../../../lib/workflow-runtime";

const MAX_ASSRT_JSON_BODY_BYTES = 64 * 1024;

function parseCandidateSource(raw: unknown): SubtitleCandidateSource | null {
  if (raw === undefined || raw === null || raw === "") return "assrt";
  if (raw === "subdl" || raw === "assrt" || raw === "xunlei" || raw === "connector") return raw;
  return null;
}

function hintsFrom(release: unknown, preference: unknown): SubtitleHints {
  const safe = typeof release === "string" && safeSubtitleLabel(release, 96) && subtitleRelease(release).label;
  return {
    ...(safe ? { release } : {}),
    ...(preference === "hans" || preference === "hant" || preference === "bilingual" || preference === "en" ? { preference } : {}),
  };
}

export async function GET(request: NextRequest) {
  await connection();
  const auth = await requireSubtitleApiAuth(request);
  if (!auth.ok) return auth.response;
  const repository = getWorkflowRepository();
  const denial = await subtitleDenial(repository, request);
  if (denial) return denial;
  const signal = mediaSignal(repository, request.signal);
  const params = request.nextUrl.searchParams;
  const keyword = (params.get("q") ?? "").trim();
  if (!keyword) return subtitleError("empty_query");
  if (keyword.length > 200 || /[\x00-\x1f\x7f]/.test(keyword)) return subtitleError("invalid_query");
  const tmdbId = parsePositiveInt(params.get("tmdbId"));
  const mediaType = parseSubtitleMediaType(params.get("mediaType"));
  const seasonNumber = parseSeasonNumber(params.get("seasonNumber"));
  const episodeNumber = parsePositiveInt(params.get("episodeNumber"));
  const capabilities = await subtitleCapabilities(repository, auth.accountId, mediaType ?? "movie");
  if (signal.aborted) return subtitleError("partition_changed");
  if (capabilities.availability !== "ready") return subtitleError(capabilities.availability);
  const hints = hintsFrom(params.get("release"), params.get("preference"));
  const stream = request.headers.get("accept") === "application/x-ndjson";
  if (capabilities.lookupMode === "host") {
    if (!isSameOriginMutation(request)) return subtitleError("restricted");
    const target = tmdbId && mediaType && exactSubtitleTarget(tmdbId, mediaType, seasonNumber, episodeNumber);
    if (!target || (params.has("seasonNumber") && seasonNumber === null) ||
        (params.has("episodeNumber") && !episodeNumber) || (params.has("episodeCode") && params.get("episodeCode") !== target.episodeCode)) {
      return subtitleError("invalid_target");
    }
    return subtitleSearchResponse(stream, signal, async (bound, progress) => {
      try {
        return await delegatedSubtitleResponse(repository, auth.accountId, { ...target, op: "search", query: keyword, ...hints,
          ...(progress ? { onProgress: page => progress({ candidates: page.candidates, pending: page.pending! }) } : {}) }, bound);
      } catch (error) { return subtitleError(subtitleRequestFailure(error)); }
    });
  }
  if (!capabilities.canConfigureSources) return subtitleError("restricted");
  const cfg = await localSubtitleConfig(repository, auth.accountId);
  const target = { title: params.get("filmTitle") || keyword, original: params.get("originalTitle") || "",
    year: Number(params.get("filmYear")) || 0 };
  const ai = mediaType === "movie" && request.headers.get("X-Mediary-Subtitle-Review") === "1" &&
    isSameOriginMutation(request) && safeSubtitleLabel(target.title, 160) &&
    (!target.original || safeSubtitleLabel(target.original, 160));
  function present(rows: AssrtCandidate[]) {
    const secrets = subtitleSecrets(cfg, rows);
    return rows.map(candidate => {
      const { ref: _ref, ...display } = displayHit("", candidate, secrets, hints);
      return { ...display, ...(mediaType === "movie" ? movieIdentity(candidate.title, target, secrets) : {}), id: candidate.id, ...(candidate.externalId ? { externalId: candidate.externalId } : {}) };
    });
  }
  return subtitleSearchResponse(stream, signal, async (bound, progress) => {
    try {
      const seen: AssrtCandidate[] = [];
      const { candidates, issue, detail } = await searchSubtitleSources({
        ...cfg, ...(tmdbId ? { tmdbId } : {}), ...(mediaType ? { mediaType } : {}),
        ...(seasonNumber !== null ? { seasonNumber } : {}), ...(episodeNumber ? { episodeNumber } : {}),
      }, keyword, bound, hints, progress ? (batch, pending) => {
        seen.push(...batch);
        progress({ candidates: present(seen), pending });
      } : undefined);
      if (bound.aborted) return subtitleError("partition_changed");
      if (issue && !candidates.length) return subtitleError(issue, undefined, detail);
      const items = present(candidates);
      const notes = issue ? [detail || "部分字幕来源未能完成查询。"] : [];
      if (ai && items.length) {
        try {
          const model = await resolveJevJudge(getAccountScopedSettings(auth.accountId, repository));
          const reviewed = await reviewMovieLabels(items as FilmIdentity[], target, model, bound);
          notes.push(reviewed ? "Jev 已复核候选片名，年份明显不同的结果由本地规则折叠。" : "未获得 Jev 判断，已保留本地结果。请检查 Jev 候选筛选设置。");
        } catch { notes.push("AI 复核暂不可用，已保留本地判断结果。"); }
        if (bound.aborted) return subtitleError("partition_changed");
      }
      return NextResponse.json({ candidates: items, capabilities, ...(notes.length ? { warning: notes.join(" ") } : {}) },
        { headers: SUBTITLE_NO_STORE });
    } catch (error) {
      if (bound.aborted) return subtitleError("partition_changed");
      const code = subtitleRequestFailure(error);
      return subtitleError(code === "unavailable" ? "source_failed" : code);
    }
  });
}

export async function POST(request: NextRequest) {
  await connection();
  const auth = await requireSubtitleApiAuth(request, { mutating: true });
  if (!auth.ok) return auth.response;
  const repository = getWorkflowRepository();
  const denial = await subtitleDenial(repository, request);
  if (denial) return denial;
  // A lost browser connection must not cancel an already approved write.
  // Partition changes still abort it immediately.
  const mutationSignal = managedFor(repository)?.signal ?? AbortSignal.timeout(70_000);
  let body: Record<string, unknown>;
  try {
    const rawBody = await readBoundedBodyBytes(request, MAX_ASSRT_JSON_BODY_BYTES);
    const parsed: unknown = JSON.parse(new TextDecoder().decode(rawBody));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("invalid body");
    }
    body = parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      return NextResponse.json(
        { error: "请求体过大" },
        { status: 413, headers: SUBTITLE_NO_STORE },
      );
    }
    return NextResponse.json(
      { error: "无效的 JSON 请求体" },
      { status: 400, headers: SUBTITLE_NO_STORE },
    );
  }

  const inspecting = body.op === "versions";
  if (body.op !== undefined && !inspecting) return subtitleError("invalid_target");
  const requestId = inspecting ? null : request.headers.get("X-Mediary-Subtitle-Request");
  const signal = requestId ? mutationSignal : mediaSignal(repository, request.signal);
  const candidateId = parsePositiveInt(body["candidateId"]);
  const tmdbId = parsePositiveInt(body["tmdbId"]);
  const mediaType = parseSubtitleMediaType(body["mediaType"]);
  if (!tmdbId || !mediaType) return subtitleError("invalid_target");
  const title = { accountId: auth.accountId, tmdbId, mediaType };
  const capabilities = await subtitleCapabilities(repository, auth.accountId, mediaType);
  if (signal.aborted) return subtitleError("partition_changed");
  if (capabilities.availability !== "ready") return subtitleError(capabilities.availability);
  if (capabilities.lookupMode === "host") {
    const season = parseSeasonNumber(body.seasonNumber);
    const target = exactSubtitleTarget(tmdbId, mediaType, season, typeof body.episodeCode === "string" ? body.episodeCode : null);
    if (!target || (body.seasonNumber !== undefined && season === null) ||
        (body.episodeCode !== undefined && body.episodeCode !== target.episodeCode) || typeof body.ref !== "string" || !/^[\w-]{43}$/.test(body.ref) ||
        Object.keys(body).some(k => !["tmdbId", "mediaType", "seasonNumber", "episodeCode", "ref", "op"].includes(k))) {
      return subtitleError("invalid_target");
    }
    const ref = body.ref;
    return withSubtitleReceipt(repository, title, requestId, body, async () => {
      try {
        return await delegatedSubtitleResponse(repository, auth.accountId, { ...target, op: inspecting ? "versions" : "import", ref,
          ...(requestId ? { requestId } : {}) }, signal);
      } catch (error) { return subtitleError(subtitleRequestFailure(error)); }
    });
  }
  if (!capabilities.canConfigureSources) return subtitleError("restricted");
  if (!candidateId) {
    return NextResponse.json(
      { error: "缺少有效的 candidateId、tmdbId 或 mediaType" },
      { status: 400, headers: SUBTITLE_NO_STORE },
    );
  }

  const source = parseCandidateSource(body["source"]);
  const idSource = candidateId >= CONNECTOR_SYNTHETIC_MIN_ID && candidateId <= CONNECTOR_SYNTHETIC_MAX_ID ? "connector"
    : candidateId >= SUBDL_SYNTHETIC_MIN_ID && candidateId <= SUBDL_SYNTHETIC_MAX_ID ? "subdl"
    : candidateId >= XUNLEI_SYNTHETIC_MIN_ID && candidateId <= XUNLEI_SYNTHETIC_MAX_ID ? "xunlei" : "assrt";
  if (source !== idSource) {
    return NextResponse.json(
      { error: "字幕候选与来源不匹配（支持 connector / xunlei / assrt / subdl）" },
      { status: 400, headers: SUBTITLE_NO_STORE },
    );
  }
  const externalId =
    typeof body["externalId"] === "string" && body["externalId"].trim()
      ? body["externalId"].trim().slice(0, source === "connector" ? 4140 : 512)
      : undefined;
  const filenameHint =
    typeof body["filenameHint"] === "string" && body["filenameHint"].trim()
      ? body["filenameHint"].trim().slice(0, 200)
      : undefined;
  if ((source === "subdl" || source === "xunlei" || source === "connector") && !externalId) {
    return NextResponse.json(
      { error: "缺少有效的字幕候选 externalId" },
      { status: 400, headers: SUBTITLE_NO_STORE },
    );
  }

  const rawSeason = body["seasonNumber"];
  const hasSeason = rawSeason !== undefined && rawSeason !== null && String(rawSeason).trim() !== "";
  const seasonNumber = hasSeason ? parseSeasonNumber(rawSeason) : null;
  if (hasSeason && seasonNumber === null) {
    return NextResponse.json(
      { error: "无效的 seasonNumber 参数" },
      { status: 400, headers: SUBTITLE_NO_STORE },
    );
  }
  const allowedSeasonsParsed = parseAllowedSeasons(body["allowedSeasons"]);
  if (!allowedSeasonsParsed.ok) {
    return NextResponse.json(
      { error: "无效的 allowedSeasons 参数" },
      { status: 400, headers: SUBTITLE_NO_STORE },
    );
  }
  const allowedSeasons = allowedSeasonsParsed.value;
  const rawEpisodeCode = typeof body["episodeCode"] === "string" ? body["episodeCode"].trim() : "";
  const targetEpisodeCode = rawEpisodeCode && rawEpisodeCode !== "auto" ? rawEpisodeCode : undefined;
  const matchEpisodeCode = typeof body["matchEpisodeCode"] === "string" ? body["matchEpisodeCode"] : undefined;
  if (body["matchEpisodeCode"] !== undefined) {
    const match = /^S(\d{2,})E(\d{2,})$/.exec(matchEpisodeCode ?? "");
    if (!match || !Number.isSafeInteger(Number(match[2])) || Number(match[2]) < 1 || Number(match[1]) !== seasonNumber ||
        mediaType === "movie" || targetEpisodeCode) {
      return NextResponse.json({ error: "无效的字幕目标集" }, { status:400, headers:SUBTITLE_NO_STORE });
    }
  }
  const episodeNumber = parsePositiveInt(body["episodeNumber"] ?? /^S\d+E(\d+)$/i.exec(matchEpisodeCode ?? rawEpisodeCode)?.[1]);
  const subtitleCfg = await localSubtitleConfig(repository, auth.accountId);
  const provider = createSubtitleProviderFromConfig({
    ...subtitleCfg, tmdbId, mediaType, signal,
    ...(seasonNumber !== null ? { seasonNumber } : {}),
    ...(episodeNumber !== null ? { episodeNumber } : {}),
  });
  if (!provider) return subtitleError("unconfigured");

  const version = body.version;
  if (version !== undefined && (typeof version !== "string" || !/^[a-f0-9]{64}$/.test(version))) return subtitleError("invalid_target");
  const hints = hintsFrom(body.release, body.preference);
  return withSubtitleReceipt(repository, title, requestId, body, async () => {
    let result: Awaited<ReturnType<typeof ingestAssrtSubtitlePackage>>;
    try {
      const fetchFiles = () =>
        provider.detailByCandidate({
          id: candidateId,
          source,
          ...(externalId ? { externalId } : {}),
          ...(filenameHint ? { filenameHint } : {}),
        });
      const files = await fetchFiles();
      if (signal.aborted) {
        return NextResponse.json({ error: "partition_changed" }, { status: 403, headers: SUBTITLE_NO_STORE });
      }
      if (files.length === 0) {
        return NextResponse.json(
          { ok: false, error: "该字幕包详情为空或暂时不可用，请换一个候选。" },
          { status: 422, headers: SUBTITLE_NO_STORE },
        );
      }

      const secrets = subtitleSecrets(subtitleCfg, [{ id: candidateId, source, ...(externalId ? { externalId } : {}), title: "", lang: "" }]);
      const options = {
        ...subtitleRoot(repository), repository,
        signal,
        accountId: auth.accountId,
        tmdbId,
        mediaType,
        candidateId,
        files,
        source,
        sourceRef: `${source}:${candidateId}`,
        refreshFiles: fetchFiles,
        ...(allowedSeasons ? { allowedSeasons } : {}),
        ...(seasonNumber !== null ? { defaultSeasonNumber: seasonNumber, targetSeasonNumber: seasonNumber } : {}),
        ...(targetEpisodeCode ? { targetEpisodeCode } : {}),
        ...(matchEpisodeCode ? { matchEpisodeCode } : {}),
        version, preferredLanguage: hints.preference, release: hints.release, singleSelection: true,
        publishedName: (fileName: string) => safeSubtitleLabel(fileName, 200) &&
          !secrets.some(s => s && fileName.includes(s)) ? fileName : "外挂字幕." + fileName.split(".").pop(),
      };
      if (inspecting) {
        const { versions } = await ingestAssrtSubtitlePackage({ ...options, inspectOnly: true });
        if (!versions.length) return subtitleError("invalid_file");
        const candidates = versions.map(v => {
          const { ref: _ref, ...meta } = displayHit("", { id: candidateId, source, title: v.fileName, lang: v.language }, secrets, hints);
          return { ...meta, version: v.id, id: candidateId, ...(externalId ? { externalId } : {}) };
        });
        return NextResponse.json({ ok: true, candidates }, { headers: SUBTITLE_NO_STORE });
      }
      result = await ingestAssrtSubtitlePackage(options);
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : "";
      if (rawMsg.startsWith("LOCAL_SUBTITLE_INVALID_CONTENT")) {
        return subtitleError("invalid_file");
      }
      return NextResponse.json(
        { ok: false, error: "导入字幕失败，请稍后重试" },
        { status: 422, headers: SUBTITLE_NO_STORE },
      );
    }

    if (signal.aborted) return subtitleError("partition_changed");
    const service = managedFor(repository);
    let shared = false;
    if (result.status === "succeeded" && result.savedSubtitles.length === 1) {
      if (service?.attached && service.role === "host") {
        shared = await service.preferSubtitle(result.savedSubtitles[0]!, true, signal).catch(() => false);
      }
      if (!shared) wakeProgressSync(repository, auth.accountId);
    }
    let subtitlesPayload: ReturnType<typeof serializeLocalSubtitle>[] | undefined;
    try {
      const allRows = await subtitleTracks(repository, { accountId: auth.accountId, tmdbId, mediaType }, capabilities);
      subtitlesPayload = allRows.map(serializeLocalSubtitle);
    } catch {
      subtitlesPayload = undefined;
    }
    const reason = result.error ?? "";
    const httpStatus = /upstream returned HTTP (\d{3})/.exec(reason)?.[1];
    const friendlyError = !reason ? undefined :
      reason.startsWith("LOCAL_SUBTITLE_INVALID_CONTENT") ? "这份字幕没有匹配的剧集或有效台词，请换一份。" :
      httpStatus ? "字幕下载服务器返回 HTTP " + httpStatus + "，请稍后重试。" :
      /ECONNRESET|UND_ERR_SOCKET|socket hang up/i.test(reason) ? "字幕下载连接被重置，请重试。" :
      /timed out|timeout/i.test(reason) ? "下载字幕超时，请重试。" :
      /ENOTFOUND|EAI_AGAIN/.test(reason) ? "无法解析字幕下载域名，请检查网络。" :
      /LOCAL_SUBTITLE_LIMIT_REACHED/.test(reason) ? "当前影片或剧集的字幕数量已达上限，请先移除不需要的字幕。" :
      /EACCES|EPERM|ENOSPC|SQLITE/.test(reason) ? "字幕保存失败，请检查本机写入权限和磁盘空间。" :
      /INVALID_ZIP|ZIP_TOO_LARGE/.test(reason) ? "字幕压缩包损坏或超出大小限制。" :
      /版本已经变化/.test(reason) ? "所选版本已经变化，请重新查看版本。" :
      "字幕下载或保存失败，请重试或选择其他版本。";
    return NextResponse.json(
      {
        ok: result.status === "succeeded",
        ...(shared ? { scope: "cinema" } : service?.attached && result.status === "succeeded" ? { notice: "本机已收录，尚未确认影院共享。" } : {}),
        ...(result.savedSubtitles.length === 1 ? { selectedId: result.savedSubtitles[0]!.id } : {}),
        capabilities,
        landedCount: result.landedCount,
        deduplicatedCount: result.deduplicatedCount,
        skippedCount: result.skippedCount,
        episodes: result.episodes,
        ...(result.warning ? { warning: result.warning } : {}),
        ...(result.error?.startsWith("LOCAL_SUBTITLE_INVALID_CONTENT") ? { code: "invalid_file" } : {}),
        ...(friendlyError ? { error: friendlyError } : {}),
        ...(subtitlesPayload !== undefined ? { subtitles: subtitlesPayload } : {}),
      },
      { status: result.status === "succeeded" ? 200 : 422, headers: SUBTITLE_NO_STORE },
    );
  });
}
