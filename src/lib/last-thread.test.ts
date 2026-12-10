import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LAST_THREAD_KEY, LAST_THREAD_LIMIT, lastThreadOf, rememberLastThread } from "./last-thread";

const store = new Map<string, string>();
const storage = { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => void store.set(key, value) };

beforeEach(() => { store.clear(); vi.stubGlobal("localStorage", storage); });
afterEach(() => vi.unstubAllGlobals());

describe("the last thread on screen per bot or room", () => {
  it("remembers one thread for each owner and keeps the newest", () => {
    rememberLastThread("bot-a", "t1");
    rememberLastThread("room-b", "t9");
    rememberLastThread("bot-a", "t2");
    expect(lastThreadOf("bot-a")).toBe("t2");
    expect(lastThreadOf("room-b")).toBe("t9");
    expect(lastThreadOf("nobody")).toBeUndefined();
  });

  it("keeps at most the newest owners", () => {
    for (let index = 0; index < LAST_THREAD_LIMIT + 5; index += 1) rememberLastThread(`o${index}`, `t${index}`);
    expect(lastThreadOf("o0")).toBeUndefined();
    expect(lastThreadOf("o4")).toBeUndefined();
    expect(lastThreadOf("o5")).toBe("t5");
    expect(Object.keys(JSON.parse(store.get(LAST_THREAD_KEY)!))).toHaveLength(LAST_THREAD_LIMIT);
  });

  it("drops the owner touched longest ago first", () => {
    for (let index = 0; index < LAST_THREAD_LIMIT; index += 1) rememberLastThread(`o${index}`, "t");
    rememberLastThread("o0", "again");
    rememberLastThread("fresh", "t");
    expect(lastThreadOf("o0")).toBe("again");
    expect(lastThreadOf("o1")).toBeUndefined();
  });

  it("reads nothing from broken data", () => {
    store.set(LAST_THREAD_KEY, "{oops");
    expect(lastThreadOf("a")).toBeUndefined();
    store.set(LAST_THREAD_KEY, "[1]");
    expect(lastThreadOf("a")).toBeUndefined();
    rememberLastThread("a", "t");
    expect(lastThreadOf("a")).toBe("t");
  });

  it("does not throw when storage is missing or refuses", () => {
    vi.stubGlobal("localStorage", { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("full"); } });
    expect(() => rememberLastThread("a", "t")).not.toThrow();
    expect(lastThreadOf("a")).toBeUndefined();
    vi.stubGlobal("localStorage", undefined);
    expect(() => rememberLastThread("a", "t")).not.toThrow();
  });
});
