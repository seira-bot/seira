import { useSyncExternalStore } from "react";

// Per device: up to which change of a page the person has seen and kept what bots did. A page opened for the first time
// starts at the change it is on, so only what a bot does after that asks for Keep or Undo.
const KEY = "seira-pages-kept";
const LIMIT = 200;

/** `card`: the newest card about the page then. A bot's next change can join it, so its places so far are kept too. */
export interface PageKept { seq: number; card?: { messageId: string; places: number } }

let kept: ReadonlyMap<string, PageKept> | null = null;
const listeners = new Set<() => void>();

function read(): ReadonlyMap<string, PageKept> {
  if (kept) return kept;
  let rows: unknown = null;
  try { rows = JSON.parse(localStorage.getItem(KEY) ?? "null"); } catch { /* unreadable: start again */ }
  kept = new Map(Array.isArray(rows) ? rows.flatMap((row: unknown): [string, PageKept][] => {
    if (!Array.isArray(row) || typeof row[0] !== "string" || typeof row[1] !== "number") return [];
    return [[row[0], { seq: row[1], ...(typeof row[2] === "string" && typeof row[3] === "number" ? { card: { messageId: row[2], places: row[3] } } : {}) }]];
  }) : []);
  return kept;
}

/** Never goes back: a later keep in another window or an older answer can't bring kept changes up again. */
export function keepPage(id: string, seq: number, card?: PageKept["card"]): void {
  const now = read();
  if ((now.get(id)?.seq ?? -1) >= seq) return;
  const next = new Map(now);
  next.delete(id);
  next.set(id, { seq, ...(card ? { card } : {}) });
  kept = new Map([...next].slice(-LIMIT));
  try { localStorage.setItem(KEY, JSON.stringify([...kept].map(([key, one]) => [key, one.seq, ...(one.card ? [one.card.messageId, one.card.places] : [])]))); } catch { /* full or blocked: it holds until a restart */ }
  for (const listener of listeners) listener();
}

export function usePageKept(id: string): PageKept | undefined {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, () => read().get(id), () => undefined);
}

export function forgetKeptPagesForTest(): void {
  kept = null;
}
