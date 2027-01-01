import { expect, it, vi } from "vitest";
import type { LanguageModel } from "ai";
import { movieIdentity, reviewMovieLabels } from "./subtitle-film-match";

const generate = vi.hoisted(() => vi.fn());
vi.mock("ai", () => ({ generateText: generate }));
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
it("submits only cleaned labels, retains year conflicts and rejects malformed reviews atomically", async () => {
  const rows = [identify("Die Welle (2008)"), identify("Waves (2019)"), identify("另一部"), identify("hidden-key")];
  const model = {} as LanguageModel;
  const signal = new AbortController().signal;
  generate.mockResolvedValueOnce({ text: '["different","invalid"]' });
  expect(await reviewMovieLabels(rows, target, model, signal)).toBe(false);
  expect(rows[0]?.filmMatch).toBe("likely");
  generate.mockResolvedValueOnce({ text: '["likely","different"]' });
  expect(await reviewMovieLabels(rows, target, model, signal)).toBe(true);
  expect(rows.map(x => x.filmMatch)).toEqual(["likely","different","different","unknown"]);
  expect(generate.mock.calls[1]![0].prompt).not.toMatch(/hidden-key|Waves/);
  expect(await reviewMovieLabels(rows, target, null, signal)).toBe(false);
});
