export type HistoryEntry = { query: string; at: number; selected: boolean };
export type HistoryAction = { kind: "list" | "clear" } | { kind: "search" | "remove" | "select"; query: string };

function key(query: string) {
  return query.trim().normalize("NFKC").toLowerCase();
}

export function updateHistory(raw: string | null | undefined, action: HistoryAction, at = Date.now()): HistoryEntry[] {
  let entries: HistoryEntry[] = [];
  try {
    const parsed = JSON.parse(raw || "[]");
    if (Array.isArray(parsed)) entries = parsed.filter(row => row && typeof row.query === "string" &&
      Number.isFinite(row.at) && typeof row.selected === "boolean").slice(0, 100);
  } catch { /* A damaged setting should not block future searches. */ }
  if (action.kind === "clear") return [];
  if (!("query" in action) || typeof action.query !== "string") return entries;
  const query = action.query.trim();
  if (!query || query.length > 512) return entries;
  const match = (row: HistoryEntry) => key(row.query) === key(query);
  if (action.kind === "select") return entries.map(row => match(row) ? { ...row, selected: true } : row);
  if (action.kind === "remove") return entries.filter(row => !match(row));
  if (action.kind !== "search") return entries;
  return [{ query, at, selected: false }, ...entries.filter(row => !match(row))].slice(0, 100);
}
