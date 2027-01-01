import { expect, it, vi } from "vitest";

import { movieIdentity, reviewMovieLabels } from "./subtitle-film-match";

const target = { title: "浪潮", original: "Die Welle", year: 2008 };
const identify = (s: string) => movieIdentity(s, target, ["hidden-key"]);

it("distinguishes translated namesakes, release names and missing evidence", () => {
  expect(identify("浪潮 · Die.Welle.2008.FRA.BluRay.720p.x264-CMCT").filmMatch).toBe("likely");
  expect(identify("Die.Welle.AKA.The.Wave.2008.BluRay.720p.MNHD-FRDS").filmMatch).toBe("likely");
  for (const text of ["浪潮 · Waves.2019.1080p.WEB-DL", "浪潮--Waves (2019) · Waves_Netflix", "La Ola 2025 · La Ola (2025) [720p]", "新浪潮 · Nouvelle Vague 2025 m1080p", "Le Samouraï (1967) (VobSub)"]) {
    expect(identify(text).filmMatch).toBe("different");
  }
  expect(identify("Die Welle (2009)").filmMatch).toBe("unknown");
  expect(identify("No clue 2008").filmMatch).toBe("unknown");
  expect(identify("浪潮").filmMatch).toBe("unknown");
  expect(identify("Die Welle 2008 2020").filmMatch).toBe("unknown");
  expect(identify("hidden-key").movieLabel).toBe("片名未知");
  expect(identify("https://example.org/film").movieLabel).toBe("片名未知");
});
it("reviews all known labels atomically and keeps uncertain matches visible", async () => {
  const rows = ["Die Welle (2008)", "Waves (2019)", "另一部", "hidden-key", "Die Welle", "浪潮", "Die Welle 2008"].map(identify);
  const judgeCandidates = vi.fn().mockResolvedValueOnce({ scores: { 0: 0.01 } })
    .mockResolvedValueOnce({ scores: { 0: 0.99, 1: 1, 2: 0.01, 3: 0.9, 4: 0.2, 5: 0.01 } });
  const signal = new AbortController().signal;
  expect(await reviewMovieLabels(rows, target, undefined, signal)).toBe(false);
  expect(await reviewMovieLabels(rows, target, { judgeCandidates }, signal)).toBe(false);
  expect(rows[0]?.aiReviewed).toBeUndefined();
  expect(await reviewMovieLabels(rows, target, { judgeCandidates }, signal)).toBe(true);
  expect(rows.map(x => x.filmMatch)).toEqual(["likely","different","different","unknown","likely","unknown","unknown"]);
  expect(JSON.stringify(judgeCandidates.mock.calls)).not.toContain("hidden-key");
  expect(rows[1]?.matchScore).toBe(1);
});
