import { useSyncExternalStore } from "react";
import { windowPrefChanged } from "./window-pref-changes";

export const SEARCH_ENGINE_KEY = "seira-browser-search-engine";

export type SearchEngineId = "duckduckgo" | "google" | "brave" | "bing" | "ecosia";

export interface SearchEngineOption {
  id: SearchEngineId;
  name: string;
  url: string;
}

export const SEARCH_ENGINES: readonly SearchEngineOption[] = [
  { id: "duckduckgo", name: "DuckDuckGo", url: "https://duckduckgo.com/?q=" },
  { id: "google", name: "Google", url: "https://www.google.com/search?q=" },
  { id: "brave", name: "Brave", url: "https://search.brave.com/search?q=" },
  { id: "bing", name: "Bing", url: "https://www.bing.com/search?q=" },
  { id: "ecosia", name: "Ecosia", url: "https://www.ecosia.org/search?q=" },
] as const;

export const DEFAULT_SEARCH_ENGINE: SearchEngineId = "duckduckgo";
const DEFAULT_SEARCH_ENGINE_URL = SEARCH_ENGINES.find((item) => item.id === DEFAULT_SEARCH_ENGINE)!.url;

export function parseSearchEngine(value: unknown, fallback: SearchEngineId = DEFAULT_SEARCH_ENGINE): SearchEngineId {
  if (typeof value === "string") {
    const found = SEARCH_ENGINES.find((item) => item.id === value);
    if (found) return found.id;
  }
  return fallback;
}

export function searchEngineUrl(engine: SearchEngineId = DEFAULT_SEARCH_ENGINE): string {
  const match = SEARCH_ENGINES.find((item) => item.id === engine);
  return match?.url ?? DEFAULT_SEARCH_ENGINE_URL;
}

let sessionChoice: SearchEngineId | undefined;
const listeners = new Set<() => void>();

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

export function readSearchEngine(): SearchEngineId {
  if (sessionChoice !== undefined) return sessionChoice;
  try {
    const raw = storage()?.getItem(SEARCH_ENGINE_KEY);
    return parseSearchEngine(raw);
  } catch {
    return DEFAULT_SEARCH_ENGINE;
  }
}

function notify() {
  for (const listener of listeners) listener();
}

function onStorage(event: StorageEvent) {
  if (event.key !== SEARCH_ENGINE_KEY && event.key !== null) return;
  if (event.storageArea && event.storageArea !== storage()) return;
  sessionChoice = undefined;
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1 && typeof window !== "undefined") {
    window.addEventListener("storage", onStorage);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && typeof window !== "undefined") {
      window.removeEventListener("storage", onStorage);
    }
  };
}

export function setSearchEngine(engine: SearchEngineId): void {
  sessionChoice = engine;
  try {
    storage()?.setItem(SEARCH_ENGINE_KEY, engine);
  } catch {
  }
  notify();
  windowPrefChanged();
}

export function useSearchEngine(): SearchEngineId {
  return useSyncExternalStore(subscribe, readSearchEngine, () => DEFAULT_SEARCH_ENGINE);
}
