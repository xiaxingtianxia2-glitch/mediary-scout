import type { JevJudge } from "@media-track/workflow";
import { safeSubtitleLabel } from "@media-track/workflow/sync";

export type FilmVerdict = "likely" | "unknown" | "different";
export type FilmTarget = { title: string; original: string; year: number };
export type FilmIdentity = { movieLabel: string; filmMatch: FilmVerdict; aiReviewed?: boolean; matchScore?: number };
const words = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const safe = (s: string, secrets: string[]) =>
  safeSubtitleLabel(s, 512) && !secrets.some(k => k && (k === s || (k.length >= 4 && s.includes(k)))) ? s : "";

export function movieIdentity(raw: string, target: FilmTarget, secrets: string[]): FilmIdentity {
  const value = safe(raw, secrets);
  const parts = value.split(/\s+·\s+/).map(p => p.replace(/[._]+/g, " ")
    .replace(/(?:^|\s|\[)(?:\d{3,4}[pi]|blu[ -]?ray|web[ -]?(?:rip|dl)|hdtv|x26[45]|hevc|remux|hdr10|dvdrip)\b.*$/i, "")
    .replace(/\s*(?:中英字幕|官方中文字幕|中文字幕|字幕组制作)\s*$/u, "")
    .replace(/\s+/g, " ").trim()).filter(p => p && !/^(?:R\d|射手网字幕|SubDL\s+\d+.*)$/i.test(p));
  const label = [...new Set(parts)].join(" · ");
  const years = [...new Set([...label.matchAll(/(?:^|[^0-9])((?:19|20)\d{2})(?![0-9p])/gi)].map(m => Number(m[1])))];
  const year = years.length === 1 ? years[0] : undefined;
  const original = words(target.original);
  const local = words(target.title);
  const names = parts.map(p => words(p.replace(/\(?\b(?:19|20)\d{2}\b\)?/g, "")));
  const hit = names.some(n => (local && n === local) ||
    (original && (n === original || n.startsWith(original + " ") || n.endsWith(" " + original))));
  const comparable = year !== undefined && target.year >= 1888 && target.year <= 2100;
  const filmMatch = comparable && Math.abs(year - target.year) > 1 ? "different"
    : comparable && year === target.year && hit ? "likely" : "unknown";
  return { movieLabel: label.slice(0, 220) || "片名未知", filmMatch };
}

// Keep local year conflicts folded and leave conflicting positive evidence visible.
export async function reviewMovieLabels(
  rows: FilmIdentity[], target: FilmTarget, judge: JevJudge | undefined, signal: AbortSignal,
): Promise<boolean> {
  const items = rows.filter(r => r.movieLabel !== "片名未知").slice(0, 30);
  if (!judge || !items.length || signal.aborted) return false;
  const { scores } = await judge.judgeCandidates({
    target: { kind: "movie", title: target.title, aliases: target.original ? [target.original] : [],
      ...(target.year >= 1888 && target.year <= 2100 ? { year: target.year } : {}) },
    candidates: items.map((item, i) => ({ id: String(i), title: item.movieLabel })),
  });
  const values = items.map((_, i) => scores[String(i)]);
  if (signal.aborted || !values.every(v => typeof v === "number" && v >= 0 && v <= 1)) return false;
  items.forEach((item, i) => {
    const score = values[i]!;
    item.matchScore = score;
    item.aiReviewed = true;
    if (item.filmMatch !== "different") {
      item.filmMatch = score >= 0.9 ? "likely" :
        score < 0.2 && item.filmMatch !== "likely" ? "different" : "unknown";
    }
  });
  return true;
}
