import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createSqliteWorkflowRepository } from "../../../packages/workflow/src/sqlite";
import { searchHistory } from "./search-history";
import { updateHistory } from "../lib/search-history";

let account = "acct_history";
let repo: ReturnType<typeof createSqliteWorkflowRepository>;
vi.mock("../lib/workflow-runtime", () => ({
  getCurrentAccountId: async () => account,
  getWorkflowRepository: () => repo,
}));
vi.mock("../lib/demo-mode", () => ({ isDemoMode: () => false }));

it("keeps unselected searches across SQLite reopen, isolates accounts and supports removal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scout-history-"));
  const path = join(dir, "test.db");
  repo = createSqliteWorkflowRepository({ path });
  try {
    await Promise.all(["  沙丘 ", "Frieren"].map(query => searchHistory({ kind: "search", query })));
    await searchHistory({ kind: "select", query: "沙丘" });
    repo.close();
    repo = createSqliteWorkflowRepository({ path });
    expect(await searchHistory({ kind: "list" })).toMatchObject([
      { query: "Frieren", selected: false }, { query: "沙丘", selected: true },
    ]);
    account = "acct_other";
    expect(await searchHistory({ kind: "list" })).toEqual([]);
    account = "acct_history";
    expect(await searchHistory({ kind: "search", query: "FRIEREN" })).toHaveLength(2);
    expect(await searchHistory({ kind: "remove", query: "frieren" })).toHaveLength(1);
    await searchHistory({ kind: "clear" });
    expect(await searchHistory({ kind: "list" })).toEqual([]);
  } finally {
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("caps entries and treats repeat searches as a new decision", () => {
  let raw = "broken";
  for (let i = 0; i <= 100; i++) raw = JSON.stringify(updateHistory(raw, { kind: "search", query: String(i) }));
  const selected = updateHistory(raw, { kind: "select", query: "1" });
  expect(selected).toHaveLength(100);
  expect(updateHistory(JSON.stringify(selected), { kind: "search", query: "1" }, 42)[0])
    .toEqual({ query: "1", selected: false, at: 42 });
});
