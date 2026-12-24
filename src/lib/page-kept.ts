import { useSyncExternalStore } from "react";

// Per device: up to which change of a page the person has seen and kept what bots did. A page opened for the first time
// starts at the change it is on, so only what a bot does after that asks for Keep or Undo.
const KEY = "seira-pages-kept";
const LIMIT = 200;
let kept: ReadonlyMap<string, number> | null = null;
const listeners = new Set<() => void>();

function read(): ReadonlyMap<string, number> {
  if (kept) return kept;
  let rows: unknown = null;
  try { rows = JSON.parse(localStorage.getItem(KEY) ?? "null"); } catch { /* unreadable: start again */ }
  kept = new Map(Array.isArray(rows) ? rows.filter((row): row is [string, number] => Array.isArray(row) && typeof row[0] === "string" && typeof row[1] === "number") : []);
  return kept;
}

/** Never goes back: a later keep in another window or an older answer can't bring kept changes up again. */
export function keepPage(id: string, seq: number): void {
  const now = read();
  if ((now.get(id) ?? -1) >= seq) return;
  const next = new Map(now);
  next.delete(id);
  next.set(id, seq);
  kept = new Map([...next].slice(-LIMIT));
  try { localStorage.setItem(KEY, JSON.stringify([...kept])); } catch { /* full or blocked: it holds until a restart */ }
  for (const listener of listeners) listener();
}

export function usePageKept(id: string): number | undefined {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, () => read().get(id), () => undefined);
}

export function forgetKeptPagesForTest(): void {
  kept = null;
}
