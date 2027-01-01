import { expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { ExternalConnectorProvider, JsonSourceDefinitionSchema, parseSourcePackage } from "../src/index.js";

it("uses the v1 search contract and maps a 115 share", async () => {
  const raw = readFileSync("docs/haisou.mediary.json", "utf8");
  const definition = JsonSourceDefinitionSchema.parse(JSON.parse(raw));
  expect(parseSourcePackage(raw)).toBeTruthy();
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ ok: true, data: { items: [
    { platform: "115", highlightedTitle: "<b>Demo</b>", shareUrl: "https://115.com/s/abc123", sharePwd: "x1y2" },
  ] } }));
  const provider = new ExternalConnectorProvider({ baseUrl: "http://127.0.0.1:8181", connectorId: "installed",
    revision: 1, bearerToken: "fixture-key", channels: ["115"], definition, fetchImpl });
  const result = await provider.search({ keyword: "Demo" });
  expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toEqual({
    query: "Demo", searchIn: "title", platforms: ["115"], page: 1, pageSize: 100,
  });
  expect(result.candidates[0]).toMatchObject({ title: "Demo", type: "115", providerPayload: { password: "x1y2" } });
});
