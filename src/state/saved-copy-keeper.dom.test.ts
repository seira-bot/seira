// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { savedOwnerOf, type SavedCopy, type ServedFor } from "@/lib/saved-copy";
import { SAVED_COPY_DB } from "@/lib/saved-copy-db";
import { fakeIndexedDb } from "@/testing/fake-indexeddb";
import type { AppState, Bot, Message } from "./store";

const A = "00000000-0000-4000-8000-00000000000a", B = "00000000-0000-4000-8000-00000000000b";
let db: ReturnType<typeof fakeIndexedDb>;
let ends: Array<() => void> = [];

const line = (id: string, text: string): Message => ({ id, role: "bot", kind: "text", text, at: 1 });
const bot = (server: string, messages = [line(`${server}-1`, `Message of ${server}`)]) => ({
  id: `bot-${server}`, threadId: `t-${server}`, name: `Bot of ${server}`, title: "", description: "", notifications: true, color: "chrome", unread: false,
  modelSelection: { instanceId: "i", model: "m" }, messages,
}) as Bot;
const servedBy = (environmentId: string, sessionId: string | null = null): ServedFor => ({ environmentId, sessionId });
const copies = () => db.rows(SAVED_COPY_DB, "copies") as SavedCopy[];
const settle = () => vi.advanceTimersByTimeAsync(0);

/** One page load of the app at the shared address: its own modules, like a new document. */
async function openPage(environmentId: string, sessionId: string | null = null) {
  vi.resetModules();
  const page = await import("@/lib/saved-copy-page"), { keepSavedCopy, SAVE_EVERY_MS } = await import("./saved-copy-keeper"), { initialState } = await import("./store");
  await page.openSavedCopies();
  await page.showSavedCopy(savedOwnerOf(sessionId === null ? { kind: "loopback", environmentId } : { kind: "session", environmentId, id: sessionId, label: "", scopes: [], expiresAt: 0 }));
  let state: AppState = { ...initialState };
  const listeners = new Set<() => void>();
  const end = keepSavedCopy({ getState: () => state, subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); } });
  ends.push(end);
  const set = (next: Partial<AppState>) => { state = { ...state, ...next }; for (const listener of listeners) listener(); };
  const { SavedServerView } = await import("@/components/SavedServerView");
  return {
    page, end, set, every: SAVE_EVERY_MS,
    live: (server: Bot, from: ServedFor | undefined) => set({ hydrated: true, bots: [server], selectedId: server.id, servedFor: from }),
    /** What the person sees before the live data. */
    painted() {
      const host = document.createElement("div");
      const root = createRoot(host);
      const Shown = () => { const copy = page.useSavedCopy(); return copy ? createElement(SavedServerView, { copy, notice: null }) : null; };
      flushSync(() => root.render(createElement(Shown)));
      return { host, text: () => { flushSync(() => {}); return host.textContent ?? ""; } };
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  db = fakeIndexedDb();
  vi.stubGlobal("indexedDB", db.factory);
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  Object.assign(window, { ogb: {} });
});
afterEach(() => {
  for (const end of ends) end();
  ends = [];
  Reflect.deleteProperty(window, "ogb");
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("a repeat open", () => {
  it("shows nothing on the first visit, and on A → B → A never a bot or message of A on B", async () => {
    const first = await openPage(A);
    expect(first.painted().text()).toBe("");
    first.live(bot("A"), servedBy(A));
    await vi.advanceTimersByTimeAsync(1_000);
    first.end();

    const second = await openPage(B);
    expect(second.painted().text()).toBe("");
    second.live(bot("B"), servedBy(B));
    await vi.advanceTimersByTimeAsync(1_000);
    second.end();

    const back = (await openPage(A)).painted();
    expect(back.text()).toContain("Bot of A");
    expect(back.text()).toContain("Message of A");
    expect(back.text()).not.toContain("of B");
    const again = (await openPage(B)).painted().text();
    expect(again).toContain("Message of B");
    expect(again).not.toContain("of A");
  });

  it("takes words alone: no other control is on", async () => {
    const first = await openPage(A);
    first.live(bot("A"), servedBy(A));
    await vi.advanceTimersByTimeAsync(1_000);
    const { host, text } = (await openPage(A)).painted();
    expect(host.querySelector("[data-saved-syncing]")?.textContent).toBe("Syncing…");
    expect(host.querySelector("[data-saved-at]")?.textContent).toMatch(/^Saved [A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2}/);
    expect(host.querySelector("textarea")?.disabled).toBe(false);
    expect(host.querySelector("[data-saved-composer]")?.textContent).toBe("Goes out when Seira connects");
    expect(host.querySelectorAll("button:not(:disabled), input:not(:disabled), a[href]")).toHaveLength(0);
    expect(text()).toContain("Bot of A");
  });

  it("keeps the composer off in a chat this person can only view", async () => {
    const first = await openPage(A);
    first.live({ ...bot("A"), yourAccess: "view" }, servedBy(A));
    await vi.advanceTimersByTimeAsync(1_000);
    const { host } = (await openPage(A)).painted();
    expect(host.querySelector("textarea")?.disabled).toBe(true);
    expect(host.querySelector("textarea")?.placeholder).toBe("Available when connected");
  });

  it("the live data takes the copy's place", async () => {
    const first = await openPage(A);
    first.live(bot("A"), servedBy(A));
    await vi.advanceTimersByTimeAsync(1_000);
    const next = await openPage(A), shown = next.painted();
    expect(shown.text()).toContain("Message of A");
    next.live(bot("A", []), servedBy(A));
    expect(shown.text()).toBe("");
  });
});

describe("what may be saved", () => {
  it("files nothing under A when another server answers at A's address, and saves no more", async () => {
    const page = await openPage(A);
    page.live(bot("A"), servedBy(A));
    await vi.advanceTimersByTimeAsync(1_000);
    page.live(bot("B"), servedBy(B));
    page.live(bot("A", [line("late", "Late line")]), servedBy(A));
    window.dispatchEvent(new Event("pagehide"));
    await vi.advanceTimersByTimeAsync(page.every * 2);
    expect(copies()).toHaveLength(1);
    expect(JSON.stringify(copies())).toContain("Message of A");
    expect(JSON.stringify(copies())).not.toContain("of B");
    expect(JSON.stringify(copies())).not.toContain("Late line");
  });

  it.each([["another session", servedBy(A, "ben")], ["an answer that does not say whose it is", undefined]])("files nothing from %s", async (_name, from) => {
    const page = await openPage(A, "anna");
    page.live(bot("A"), from);
    await vi.advanceTimersByTimeAsync(page.every);
    expect(copies()).toEqual([]);
  });

  it("saves at once when a saved message is deleted, and otherwise at most every ten seconds", async () => {
    const page = await openPage(A);
    page.live(bot("A", [line("one", "First"), line("two", "Second")]), servedBy(A));
    await vi.advanceTimersByTimeAsync(1_000);
    page.live(bot("A", [line("one", "First"), line("two", "Second"), line("three", "Third")]), servedBy(A));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(JSON.stringify(copies())).not.toContain("Third");
    page.live(bot("A", []), servedBy(A));
    await settle();
    expect(copies()[0]?.chat?.messages).toEqual([]);
  });

  it("saves the rows alone when the open bot is deleted and the next chat has not loaded, and that chat once it has", async () => {
    const page = await openPage(A);
    const next = { ...bot("B", [line("newest", "Newest line")]), hasMore: true };
    page.set({ hydrated: true, bots: [bot("A"), next], selectedId: "bot-A", servedFor: servedBy(A) });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(copies()[0]?.chat?.ownerId).toBe("bot-A");
    page.set({ bots: [next], selectedId: "bot-B" });
    window.dispatchEvent(new Event("pagehide"));
    await settle();
    expect(JSON.stringify(copies())).not.toContain("of A");
    expect(copies()[0]?.sections[0]?.bots.map((row) => row.id)).toEqual(["bot-B"]);
    expect(copies()[0]?.chat).toBeNull();
    page.set({ bots: [bot("B", [line("older", "Older line"), line("newest", "Newest line")])] });
    window.dispatchEvent(new Event("pagehide"));
    await settle();
    expect(copies()[0]?.chat?.messages.map((message) => message.id)).toEqual(["older", "newest"]);
  });

  it("does nothing in a browser", async () => {
    Reflect.deleteProperty(window, "ogb");
    const page = await openPage(A);
    page.live(bot("A"), servedBy(A));
    await vi.advanceTimersByTimeAsync(page.every);
    expect(copies()).toEqual([]);
  });

  it("goes on without a copy when IndexedDB is broken", async () => {
    vi.stubGlobal("indexedDB", { open: () => { throw new Error("blocked"); }, deleteDatabase: () => { throw new Error("blocked"); } });
    const page = await openPage(A);
    expect(page.painted().text()).toBe("");
    page.live(bot("A"), servedBy(A));
    await expect(page.page.endSavedCopies()).resolves.toBeUndefined();
  });

  it("goes on without a copy when IndexedDB does not answer", async () => {
    vi.stubGlobal("indexedDB", { open: () => ({}) });
    vi.resetModules();
    const page = await import("@/lib/saved-copy-page"), opening = page.openSavedCopies();
    await vi.advanceTimersByTimeAsync(500);
    await opening;
    await page.showSavedCopy(savedOwnerOf({ kind: "loopback", environmentId: A }));
    expect(page.savedCopyOwner()).toBeNull();
  });
});

describe("a sign-out", () => {
  it("deletes the copy, takes it off this page, and a save that comes late is lost", async () => {
    const first = await openPage(A, "anna");
    first.live(bot("A"), servedBy(A, "anna"));
    await vi.advanceTimersByTimeAsync(1_000);
    const next = await openPage(A, "anna"), shown = next.painted();
    expect(shown.text()).toContain("Message of A");
    first.live(bot("A", [line("late", "Late line")]), servedBy(A, "anna"));
    await next.page.endSavedCopies();
    expect(shown.text()).toBe("");
    window.dispatchEvent(new Event("pagehide"));
    await vi.advanceTimersByTimeAsync(first.every * 2);
    expect(copies()).toEqual([]);
    expect((await openPage(A, "anna")).painted().text()).toBe("");
  });

  it("a session the server ended deletes the copy", async () => {
    const page = await openPage(A, "anna");
    page.live(bot("A"), servedBy(A, "anna"));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(copies()).toHaveLength(1);
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }));
    const { noteRefusedRequest, sessionCheck } = await import("@/lib/session-ended");
    noteRefusedRequest();
    await sessionCheck();
    await vi.advanceTimersByTimeAsync(10);
    expect(copies()).toEqual([]);
  });
});
