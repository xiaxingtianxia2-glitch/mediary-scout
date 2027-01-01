"use server";

import { getCurrentAccountId, getWorkflowRepository } from "../lib/workflow-runtime";
import { isDemoMode } from "../lib/demo-mode";
import { updateHistory, type HistoryAction, type HistoryEntry } from "../lib/search-history";

const KEY = "search_history_v1";
const pending = new Map<string, Promise<HistoryEntry[]>>();

export async function searchHistory(action: HistoryAction): Promise<HistoryEntry[]> {
  if (isDemoMode()) return [];
  const account = await getCurrentAccountId();
  if (!account || account === "acct_unauthenticated") throw new Error("请先登录");
  if ("query" in action && (typeof action.query !== "string" || action.query.length > 512)) {
    throw new Error("搜索词过长");
  }
  const repo = getWorkflowRepository();
  const run = async () => {
    const raw = await repo.getAccountSetting(account, KEY);
    const entries = updateHistory(raw, action);
    if (action.kind !== "list") {
      await repo.setAccountSetting(account, KEY, JSON.stringify(entries));
    }
    return entries;
  };
  // Serialize concurrent tabs in the desktop server so a late write cannot undo a deletion.
  const previous = pending.get(account);
  const current = previous ? previous.then(run, run) : run();
  pending.set(account, current);
  try { return await current; }
  finally { if (pending.get(account) === current) pending.delete(account); }
}
