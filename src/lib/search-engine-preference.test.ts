import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_SEARCH_ENGINE,
  parseSearchEngine,
  SEARCH_ENGINES,
  searchEngineUrl,
  type SearchEngineId,
} from "./search-engine-preference";

const hook = vi.hoisted(() => ({
  subscribe: undefined as undefined | ((listener: () => void) => () => void),
  snapshot: undefined as undefined | (() => SearchEngineId),
  serverSnapshot: undefined as undefined | (() => SearchEngineId),
}));

vi.mock("react", () => ({
  useSyncExternalStore: (
    subscribe: (listener: () => void) => () => void,
    snapshot: () => SearchEngineId,
    serverSnapshot: () => SearchEngineId,
  ) => {
    Object.assign(hook, { subscribe, snapshot, serverSnapshot });
    return snapshot();
  },
}));

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: vi.fn((key: string) => values.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => values.set(key, value)),
    removeItem: (key: string) => values.delete(key),
    clear: () => values.clear(),
  };
}

let local: ReturnType<typeof memoryStorage>;
let browser: EventTarget;

function storageEvent(key: string | null, storageArea: unknown = local) {
  browser.dispatchEvent(Object.assign(new Event("storage"), { key, storageArea }));
}

describe("searchEngineUrl and parseSearchEngine", () => {
  it("resolves the query URL for every supported engine and falls back to default", () => {
    expect(searchEngineUrl("duckduckgo")).toBe("https://duckduckgo.com/?q=");
    expect(searchEngineUrl("google")).toBe("https://www.google.com/search?q=");
    expect(searchEngineUrl("brave")).toBe("https://search.brave.com/search?q=");
    expect(searchEngineUrl("bing")).toBe("https://www.bing.com/search?q=");
    expect(searchEngineUrl("ecosia")).toBe("https://www.ecosia.org/search?q=");
    expect(searchEngineUrl("unknown" as SearchEngineId)).toBe(searchEngineUrl(DEFAULT_SEARCH_ENGINE));
  });

  it("parses valid engine IDs and falls back to default", () => {
    expect(parseSearchEngine("google")).toBe("google");
    expect(parseSearchEngine("brave")).toBe("brave");
    expect(parseSearchEngine("bing")).toBe("bing");
    expect(parseSearchEngine("ecosia")).toBe("ecosia");
    expect(parseSearchEngine("duckduckgo")).toBe("duckduckgo");
    expect(parseSearchEngine("unknown")).toBe(DEFAULT_SEARCH_ENGINE);
    expect(parseSearchEngine(null)).toBe(DEFAULT_SEARCH_ENGINE);
    expect(parseSearchEngine(undefined)).toBe(DEFAULT_SEARCH_ENGINE);
  });
});

describe("the search engine choice preference", () => {
  beforeEach(() => {
    vi.resetModules();
    local = memoryStorage();
    browser = new EventTarget();
    vi.stubGlobal("localStorage", local);
    vi.stubGlobal("window", browser);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("defaults to DuckDuckGo and ignores malformed values without writing anything", async () => {
    const preference = await import("./search-engine-preference");
    expect(preference.useSearchEngine()).toBe("duckduckgo");
    expect(hook.serverSnapshot!()).toBe("duckduckgo");
    for (const value of ["", "yahoo", "ask", "DUCKDUCKGO", "1", "null"]) {
      local.setItem(preference.SEARCH_ENGINE_KEY, value);
      expect(preference.useSearchEngine()).toBe("duckduckgo");
    }
    local.setItem.mockClear();
    preference.useSearchEngine();
    expect(local.setItem).not.toHaveBeenCalled();
  });

  it("persists choices and reflects them across reloads", async () => {
    for (const item of SEARCH_ENGINES) {
      let preference = await import("./search-engine-preference");
      preference.setSearchEngine(item.id);
      expect(local.getItem(preference.SEARCH_ENGINE_KEY)).toBe(item.id);
      expect(preference.useSearchEngine()).toBe(item.id);
      vi.resetModules();
      preference = await import("./search-engine-preference");
      expect(preference.useSearchEngine()).toBe(item.id);
    }
  });

  it("notifies listeners immediately and handles storage events", async () => {
    const preference = await import("./search-engine-preference");
    preference.useSearchEngine();
    const listener = vi.fn();
    const unsubscribe = hook.subscribe!(listener);

    preference.setSearchEngine("google");
    expect(listener).toHaveBeenCalledTimes(1);

    storageEvent(preference.SEARCH_ENGINE_KEY);
    expect(listener).toHaveBeenCalledTimes(2);

    // Unrelated storage event should be ignored
    storageEvent("other-key");
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
    preference.setSearchEngine("bing");
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
