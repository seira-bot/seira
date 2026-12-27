// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BoardCard } from "../../../shared/board";
import type { NeedsYouItem } from "../../../shared/today";

const server = vi.hoisted(() => ({
  calls: [] as Array<{ path: string; body?: Record<string, unknown> }>,
  cards: [] as unknown[],
  strip: {} as Record<string, unknown>,
  loadFails: false,
  taskFails: false,
  closeFails: false,
  boardWait: null as Promise<void> | null,
  todos: [] as unknown[],
  picker: "cleo" as string | null,
  choosesBot: undefined as "you" | "users" | undefined,
  todoFails: false,
  todoRefusal: null as Record<string, unknown> | null,
  todoWait: null as Promise<void> | null,
}));
const toasts = vi.hoisted(() => ({ list: [] as Array<{ text: string; actions?: Array<{ label: string; run: () => void }> }> }));
vi.mock("@/lib/power", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/power")>()),
  showToast: (text: string, options?: { actions?: Array<{ label: string; run: () => void }> }) => { toasts.list.push({ text, actions: options?.actions }); },
}));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("@/lib/live-events", () => ({ listenLiveFrames: () => () => {} }));
const ApiError = vi.hoisted(() => class extends Error { body?: Record<string, unknown>; });
vi.mock("@/state/api", () => ({
  api: vi.fn(async (path: string, init?: RequestInit) => {
    server.calls.push({ path, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (path === "/api/board?goals=1") { if (server.loadFails) throw new Error("down"); await server.boardWait; return { cards: server.cards, ...server.strip }; }
    if (path === "/api/board/close") { if (server.closeFails) throw new Error("down"); return { ok: true }; }
    if (path === "/api/auth/session") return {};
    if (path === "/api/todos" && !init?.method) return { todos: server.todos, picker: server.picker, choosesBot: server.choosesBot };
    if (path.startsWith("/api/todos") && server.todoRefusal) throw Object.assign(new ApiError(), { body: server.todoRefusal });
    if (path === "/api/todos" && init?.method === "POST") { await server.todoWait; if (server.todoFails) throw new Error("down"); return { todos: [{ id: "t-new", title: "x", status: "open", start: { kind: "free" }, rank: 9, madeBy: { kind: "person", name: "Rama" }, attempts: 0, depth: 0, createdAt: 1, updatedAt: 1 }] }; }
    if (path === "/api/todos/picker") return { ok: true };
    if (path.startsWith("/api/todos/") && init?.method === "PATCH") return { todo: server.todos.find((one) => (one as { id: string }).id === path.split("/").pop()) ?? {} };
    if (path.startsWith("/api/todos/")) return { ok: true };
    if (path === "/api/inbox") return inboxFixture.view();
    return {};
  }),
  ApiError,
}));
const inboxFixture = vi.hoisted(() => ({ view: () => null as unknown }));

import { initialState, StoreContext, type AppState, type Bot } from "@/state/store";
import { loadBoard, resetBoardForTest, setBoardFilter } from "@/state/board";
import { resetTodosForTest } from "@/state/todos";
import { clearBoardCardRequest, requestBoardCard } from "@/lib/board-focus";
import { closeInbox, setInboxView } from "@/state/inbox";
import { setNeedsYou } from "@/state/needs-you";
import { inboxView, questionRow } from "@/testing/inbox-fixture";
import { clearPageRequests, requestPage } from "@/lib/page-requests";
import { BoardPage } from "./BoardPage";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bot = (id: string, name: string) => ({ id, name, color: "blue", threadId: `${id}-main`, tasks: [] }) as unknown as Bot;
const BOTS = [bot("scout", "Scout"), bot("cleo", "Cleo")];
const card = (id: string, patch: Partial<BoardCard> = {}): BoardCard => ({
  id, kind: "thread", column: "working", state: "running", title: `Title ${id}`, botId: "scout", threadId: `th-${id}`, createdAt: 1, updatedAt: Date.now(), ...patch,
});
const todo = (id: string, patch: Record<string, unknown> = {}) => ({
  id, title: `Todo ${id}`, status: "queued", start: { kind: "free" }, rank: 1, madeBy: { kind: "person", name: "Rama" }, attempts: 0, depth: 0, createdAt: 1, updatedAt: 1, botId: "scout", ...patch,
});
const todoCard = (id: string, patch: Partial<BoardCard> = {}): BoardCard => card(`todo:${id}`, { kind: "todo", column: "todo", state: "queued", title: `Todo ${id}`, todoId: id, group: "next", place: 1, threadId: undefined, ...patch });
const TODOS = [todo("a"), todo("b", { rank: 2 }), todo("o", { botId: undefined, status: "open" })];
const TODO_CARDS = [
  todoCard("a"),
  todoCard("b", { place: 2 }),
  todoCard("o", { state: "open", group: "open", botId: "", place: undefined }),
];
const CARDS = [
  card("thread:q", { column: "todo", state: "queued", group: "next" }),
  card("thread:w1"),
  card("thread:w2", { botId: "cleo" }),
  card("thread:n", { column: "needs-you", state: "needs-input", question: "Which page?", threadId: "scout-main" }),
  card("handoff:h", { kind: "handoff", column: "done", state: "completed", result: "All set", fromBotId: "cleo", brief: "Do it" }),
  card("routine:r1", { kind: "routine", threadId: "run-thread", title: "Daily digest" }),
];

let root: Root;
const dispatch = vi.fn();
const media = (narrow: boolean) => vi.stubGlobal("matchMedia", (query: string) => ({ matches: narrow && query.includes("760"), addEventListener() {}, removeEventListener() {} }));
const mount = () => act(async () => {
  root.render(createElement(StoreContext.Provider,
    { value: { state: { ...initialState, bots: BOTS, groups: [] } as AppState, dispatch, flushBotPatches: vi.fn(), refreshInstances: vi.fn(), refreshModels: vi.fn() } as never }, createElement(BoardPage)));
});
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const $ = (selector: string) => document.querySelector<HTMLElement>(selector);
const click = (el: HTMLElement | null) => act(async () => { el!.click(); });
const buttonNamed = (name: string) => [...document.querySelectorAll<HTMLElement>("button")].find((one) => one.textContent?.trim() === name || one.getAttribute("aria-label") === name) ?? null;
const type = (input: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});
const key = (el: HTMLElement, name: string) => act(async () => { el.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true })); });

beforeEach(async () => {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  server.calls.length = 0; server.cards = CARDS; server.strip = {}; server.todos = []; server.picker = "cleo"; server.choosesBot = undefined; server.todoFails = false; server.todoRefusal = null; server.todoWait = null; toasts.list.length = 0; server.loadFails = false; server.taskFails = false; server.closeFails = false;
  inboxFixture.view = () => inboxView([questionRow]);
  dispatch.mockClear();
  resetBoardForTest();
  resetTodosForTest();
  clearBoardCardRequest();
  try { localStorage.clear(); } catch { /* none */ }
  setInboxView(null);
  media(false);
});
afterEach(() => {
  act(() => root.unmount());
  setNeedsYou(null);
  closeInbox(); setInboxView(null); setBoardFilter(null);
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("the Board page", () => {
  it("leaves one way back on a phone, the app's round button to the home", async () => {
    await mount();
    const back = $("main > header button")!;
    expect(back.getAttribute("aria-label")).toBe("Back");
    expect(back.className).toContain("max-md:hidden");
  });

  it("shows four columns with a heading and no count", async () => {
    await mount(); await settle();
    expect([...document.querySelectorAll("h2")].map((h) => h.textContent)).toEqual(["To do", "Working", "Needs you", "Done"]);
    expect($("[data-board-column=working]")!.querySelectorAll("[data-board-card]")).toHaveLength(3);
    expect($("[data-board-card='handoff:h']")!.textContent).toContain("From Cleo");
    expect($("[data-board-card='routine:r1']")!.textContent).toContain("Daily digest");
  });

  it("opens a card in a panel with its details and closes it with Escape or the close button", async () => {
    await mount(); await settle();
    await click($("[data-board-card='handoff:h']"));
    const panel = $("[data-board-panel]")!;
    expect(panel.textContent).toContain("All set");
    expect(panel.textContent).toContain("Do it");
    expect(buttonNamed("Open conversation")).not.toBeNull();
    await key(buttonNamed("Close")!, "Escape");
    expect($("[data-board-panel]")).toBeNull();
    await click($("[data-board-card='handoff:h']"));
    await click(buttonNamed("Close"));
    expect($("[data-board-panel]")).toBeNull();
  });

  it("answers a waiting card with its Inbox answer", async () => {
    await mount(); await settle();
    await click($("[data-board-card='thread:n']")); await settle();
    expect($("[data-board-panel] [data-inbox-answer-kind='question']")).not.toBeNull();
  });

  it("moves a Needs you card to Done with one button, and says so", async () => {
    await mount(); await settle();
    await click($("[data-board-card='thread:n']")); await settle();
    server.cards = CARDS.map((one) => one.id === "thread:n"
      ? { ...one, column: "done", state: "closed", question: undefined, closedBy: { kind: "person", name: "Rama" }, closedReason: "Handled by phone" } as BoardCard : one);
    await click(buttonNamed("Move to Done")); await settle();
    expect(server.calls.find((call) => call.path === "/api/board/close")?.body).toEqual({ cardId: "thread:n" });
    expect($("[aria-live=polite]")!.textContent).toContain("Moved to Done.");
    expect($("[data-board-column=done] [data-board-card='thread:n']")!.textContent).toContain("Closed by Rama");
    const panel = $("[data-board-panel]")!;
    expect(panel.textContent).toContain("Closed by Rama");
    expect(panel.textContent).toContain("Handled by phone");
    expect(buttonNamed("Move to Done")).toBeNull();
  });

  it("says when a card could not be moved, and keeps the button", async () => {
    server.closeFails = true;
    await mount(); await settle();
    await click($("[data-board-card='thread:n']")); await settle();
    await click(buttonNamed("Move to Done")); await settle();
    expect($("[data-board-panel] [role=alert]")!.textContent).toBe("Couldn't move this card. Try again.");
    expect(buttonNamed("Move to Done")).not.toBeNull();
  });

  it("offers Move to Done only on a Needs you card", async () => {
    await mount(); await settle();
    for (const id of ["thread:q", "thread:w1", "handoff:h"]) {
      await click($(`[data-board-card='${id}']`));
      expect(buttonNamed("Move to Done"), id).toBeNull();
    }
    await click($("[data-board-card='thread:n']"));
    expect(buttonNamed("Move to Done")).not.toBeNull();
  });

  it("hides Move to Done when the person may only view the card's bot", async () => {
    const view = { ...bot("scout", "Scout"), yourAccess: "view" } as unknown as Bot;
    server.cards = [card("thread:v", { column: "needs-you", state: "waiting-on-you" })];
    await act(async () => {
      root.render(createElement(StoreContext.Provider,
        { value: { state: { ...initialState, bots: [view], groups: [] } as AppState, dispatch, flushBotPatches: vi.fn(), refreshInstances: vi.fn(), refreshModels: vi.fn() } as never }, createElement(BoardPage)));
    });
    await settle();
    await click($("[data-board-card='thread:v']"));
    expect($("[data-board-panel]")).not.toBeNull();
    expect(buttonNamed("Move to Done")).toBeNull();
  });

  it("names a bot that closed a card", async () => {
    server.cards = [card("thread:c", { column: "done", state: "closed", closedBy: { kind: "bot", botId: "cleo" }, closedReason: "No longer needed" })];
    await mount(); await settle();
    expect($("[data-board-card='thread:c']")!.textContent).toContain("Closed by Cleo");
    await click($("[data-board-card='thread:c']"));
    expect($("[data-board-panel]")!.textContent).toContain("No longer needed");
  });

  it("makes every card a button that a keyboard reaches", async () => {
    await mount(); await settle();
    const cardEl = $("[data-board-card='thread:w1']")!;
    expect(cardEl.tagName).toBe("BUTTON");
    expect(cardEl.getAttribute("tabindex")).not.toBe("-1");
  });

  it("says that an idle conversation has nothing running, and offers no Stop", async () => {
    server.cards = [card("thread:idle", { idle: true, updatedAt: Date.now() - 2 * 3_600_000 }), card("thread:busy")];
    await mount(); await settle();
    expect($("[data-board-card='thread:idle']")!.textContent).toContain("Nothing running · last message 2");
    await click($("[data-board-card='thread:idle']"));
    expect(buttonNamed("Stop")).toBeNull();
    await click($("[data-board-card='thread:busy']"));
    expect(buttonNamed("Stop")).not.toBeNull();
  });

  it("stops a working conversation, and a routine run, and says so", async () => {
    await mount(); await settle();
    await click($("[data-board-card='thread:w1']"));
    await click(buttonNamed("Stop"));
    expect(dispatch).toHaveBeenCalledWith({ type: "interrupt", botId: "scout", threadId: "th-thread:w1" });
    expect($("[aria-live=polite]")!.textContent).toContain("Stopped.");
    await click($("[data-board-card='routine:r1']"));
    await click(buttonNamed("Stop"));
    expect(dispatch).toHaveBeenCalledWith({ type: "cancelRoutineRun", runId: "r1" });
  });

  it("stops a group conversation with the group's own stop", async () => {
    server.cards = [card("thread:g", { groupId: "room", threadId: "room-main" })];
    await mount(); await settle();
    await click($("[data-board-card='thread:g']"));
    await click(buttonNamed("Stop"));
    expect(dispatch).toHaveBeenCalledWith({ type: "interruptGroup", groupId: "room", threadId: "room-main" });
  });

  it("shows the bot's latest words on a thread card, at most two lines, above its state", async () => {
    server.cards = [
      card("thread:said", { statusLine: "Comparing 3 pricing pages" }),
      card("thread:quiet"),
      card("goal:g", { kind: "goal", statusLine: "Two of three are in" }),
    ];
    await mount(); await settle();
    const words = $("[data-board-card='thread:said'] [data-board-status]")!;
    expect(words.textContent).toBe("Comparing 3 pricing pages");
    expect(words.className).toContain("line-clamp-2");
    expect(words.nextElementSibling!.textContent).toBe("Working…");
    expect(document.querySelectorAll("[data-board-status]")).toHaveLength(1);
    await click($("[data-board-view=bybot]"));
    expect($("[data-board-card='thread:said'] [data-board-status]")!.textContent).toBe("Comparing 3 pricing pages");
  });

  describe("a goal with parts", () => {
    const part = (id: string, patch: Partial<BoardCard> = {}) => card(`handoff:${id}`, { kind: "handoff", parentCardId: "goal:g", ...patch });
    const goal = (column: BoardCard["column"], done: number, total: number, patch: Partial<BoardCard> = {}) => card("goal:g", { kind: "goal", column, title: "Launch the page", children: { done, total }, ...patch });
    const asks = { column: "needs-you", state: "needs-input", question: "Which price?" } as const;
    const done = { column: "done", state: "completed" } as const;
    const box = () => $("[data-board-goal='goal:g']")!;
    const summary = () => box().querySelector("[data-board-goal-summary]")!.textContent;
    const rows = () => [...box().querySelectorAll<HTMLElement>("[data-board-card]")].map((row) => row.dataset.boardCard);
    const fold = () => box().querySelector<HTMLElement>("[data-board-goal-fold]");
    const show = async (cards: BoardCard[]) => { server.cards = cards; await mount(); await settle(); };

    it("is one card in its own column, with a row for each part, the one that asks first", async () => {
      await show([goal("needs-you", 2, 3), part("a", done), part("b", { ...done, botId: "cleo" }), part("c", { ...asks, botId: "cleo" }), card("thread:alone")]);
      expect($("[data-board-column=needs-you]")!.contains(box())).toBe(true);
      expect(summary()).toBe("2 of 3 done · 1 needs you");
      expect(rows()[0]).toBe("handoff:c");
      expect(rows()).toHaveLength(3);
      expect($("[data-board-card='handoff:c']")!.textContent).toBe("CleoAsked you somethingWhich price?");
      expect($("[data-board-card='handoff:c'] [data-board-part-dot]")!.dataset.boardPartDot).toBe("needs-you");
      expect($("[data-board-column=done]")!.querySelector("[data-board-card]")).toBeNull();
      expect(document.querySelectorAll("[data-board-card='handoff:a']")).toHaveLength(1);
      expect($("[data-board-column=working] [data-board-card='thread:alone']")).not.toBeNull();
      expect($("[data-board-card='goal:g']")).toBeNull();
    });

    it("folds the rows after four, and keeps the open part on screen", async () => {
      await show([goal("working", 0, 6), ...["a", "b", "c", "d", "e", "f"].map((id, at) => part(id, { updatedAt: 100 - at }))]);
      expect(rows()).toEqual(["a", "b", "c", "d"].map((id) => `handoff:${id}`));
      expect(fold()!.textContent).toBe("Show 2 more");
      expect(fold()!.getAttribute("aria-expanded")).toBe("false");
      await click(fold());
      expect(rows()).toHaveLength(6);
      expect(fold()!.textContent).toBe("Show less");
      expect(document.getElementById(fold()!.getAttribute("aria-controls")!)!.children).toHaveLength(6);
      await click(fold());
      expect(rows()).toHaveLength(4);
      await act(async () => { requestBoardCard("handoff:f"); });
      expect($("[data-board-card='handoff:f']")!.getAttribute("aria-current")).toBe("true");
      expect(rows()).toEqual(["a", "b", "c", "d", "f"].map((id) => `handoff:${id}`));
      expect(fold()!.textContent).toBe("Show 1 more");
      await click(fold());
      expect(rows()).toHaveLength(6);
      await click(fold());
      expect(rows()).toHaveLength(5);
    });

    it("shows four parts without a fold", async () => {
      await show([goal("working", 0, 4), ...["a", "b", "c", "d"].map((id) => part(id))]);
      expect(rows()).toHaveLength(4);
      expect(fold()).toBeNull();
    });

    it("sits in Done when every part is done, and counts as one finished thing", async () => {
      setNeedsYou([]);
      await show([goal("done", 2, 2), part("a", done), part("b", done)]);
      expect($("[data-board-column=done]")!.contains(box())).toBe(true);
      expect(summary()).toBe("2 of 2 done");
      expect($("[data-board-all-done]")!.textContent).toBe("Nothing needs you. 1 thing finished today.");
    });

    it("says that nothing needs the person while the conversation of a finished goal rests", async () => {
      setNeedsYou([]);
      await show([goal("done", 1, 1), part("a", done), card("thread:root", { parentCardId: "goal:g", idle: true })]);
      expect($("[data-board-all-done]")!.textContent).toBe("Nothing needs you. 1 thing finished today.");
    });

    it("shows the problem of a part that failed, and the words of a conversation", async () => {
      await show([goal("needs-you", 0, 1), part("a", { column: "needs-you", state: "failed", error: "No access to the folder" }), card("thread:root", { parentCardId: "goal:g", statusLine: "Two pages compared" })]);
      const failed = $("[data-board-card='handoff:a']")!;
      expect(failed.textContent).toBe("ScoutRan into a problemNo access to the folder");
      expect(failed.querySelector("[data-board-part-dot]")!.className).toContain("bg-danger");
      expect(summary()).toBe("0 of 1 done · 1 needs you");
      expect($("[data-board-card='thread:root']")!.textContent).toContain("Two pages compared");
    });

    it("keeps the focus on the goal when a part moves under the fold", async () => {
      const others = ["a", "b", "c", "d"].map((id) => part(id));
      await show([goal("needs-you", 0, 5), ...others, part("q", asks)]);
      await click($("[data-board-card='handoff:q']"));
      server.cards = [goal("working", 1, 5), ...others, part("q", done)];
      await click(buttonNamed("Move to Done")); await settle();
      await key($("[data-board-panel]")!, "Escape");
      await act(async () => { await new Promise((resolve) => requestAnimationFrame(() => resolve(null))); });
      expect(box().contains(document.activeElement)).toBe(true);
    });

    describe("on a narrow window", () => {
      const step = (move: "back" | "forward") => act(async () => {
        const moved = new Promise((resolve) => window.addEventListener("popstate", resolve, { once: true }));
        window.history[move]();
        await moved;
      });
      const drain = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
      const frame = () => act(async () => { await new Promise((resolve) => requestAnimationFrame(() => resolve(null))); });
      const screen = () => $("[data-board-goal-screen]");
      const link = () => $("[data-board-goal-open]")!;
      const list = () => $("[data-board-list]")!;
      const six = ["a", "b", "c", "d", "e", "f"];
      const scrollTo = (box: HTMLElement, top: number) => act(async () => { box.scrollTop = top; box.dispatchEvent(new Event("scroll")); });
      let before: string;

      beforeEach(async () => {
        media(true);
        window.history.replaceState({ place: "board" }, "", "/");
        before = JSON.stringify(window.history.state);
        await show([goal("needs-you", 0, 6), ...six.map((id) => part(id, asks)), card("thread:alone")]);
      });
      afterEach(drain);

      it("shows only its header in the list, and opens a screen with every part as a row", async () => {
        expect(link().textContent).toBe("Launch the page0 of 6 done · 6 need you");
        expect(rows()).toEqual([]);
        await click(link());
        expect(list()).toBeNull();
        expect(screen()!.querySelector("h2")!.textContent).toBe("Launch the page");
        expect(screen()!.getAttribute("aria-labelledby")).toBe(screen()!.querySelector("h2")!.id);
        expect(rows()).toHaveLength(6);
        expect(fold()).toBeNull();
        expect(buttonNamed("New todo")).toBeNull();
        expect(document.activeElement).toBe(buttonNamed("Back to the Board"));
      });

      it.each([
        ["its Back button", () => click(buttonNamed("Back to the Board"))],
        ["the browser's Back", () => step("back")],
      ])("returns with %s to the same place in the list and to its card", async (_name, back) => {
        await scrollTo(list(), 240);
        link().focus();
        await click(link());
        await back(); await frame(); await drain();
        expect(screen()).toBeNull();
        expect(list().scrollTop).toBe(240);
        expect(document.activeElement).toBe(link());
        expect(JSON.stringify(window.history.state)).toBe(before);
      });

      it("opens a part in the same panel, and Back closes the part before the goal", async () => {
        await click(link());
        await scrollTo(screen()!.querySelector<HTMLElement>(".overflow-y-auto")!, 90);
        await click($("[data-board-card='handoff:f']"));
        expect($("[data-board-panel]")!.textContent).toContain("Which price?");
        expect(screen()).toBeNull();
        await step("back"); await frame();
        expect($("[data-board-panel]")).toBeNull();
        expect(rows()).toHaveLength(6);
        expect(screen()!.querySelector<HTMLElement>(".overflow-y-auto")!.scrollTop).toBe(90);
        expect(document.activeElement).toBe($("[data-board-card='handoff:f']"));
        await step("back");
        expect(screen()).toBeNull();
        expect(list()).not.toBeNull();
        expect(JSON.stringify(window.history.state)).toBe(before);
      });

      it("keeps the goal open when the panel of a part closes with its button", async () => {
        await click(link());
        await click($("[data-board-card='handoff:b']"));
        await click(buttonNamed("Close")); await frame(); await drain();
        expect(document.activeElement).toBe($("[data-board-card='handoff:b']"));
        await step("back");
        expect(screen()).toBeNull();
        expect(JSON.stringify(window.history.state)).toBe(before);
      });

      it("drops the history entries of the goal and its part when the Board closes under them", async () => {
        await click(link());
        await click($("[data-board-card='handoff:b']"));
        await act(async () => { root.render(null); }); await drain();
        expect(JSON.stringify(window.history.state)).toBe(before);
      });

      it("goes back to the list when the goal leaves the Board", async () => {
        await click(link());
        server.cards = [card("thread:alone")];
        await act(async () => { await loadBoard(); }); await frame(); await drain();
        expect(screen()).toBeNull();
        expect($("[data-board-card='thread:alone']")).not.toBeNull();
        expect(document.activeElement).toBe(buttonNamed("New todo"));
        expect(JSON.stringify(window.history.state)).toBe(before);
      });

      it("opens the new todo form in the list with N", async () => {
        await click(link());
        await key(document.body, "n");
        expect(screen()).toBeNull();
        expect($("[data-board-list-group=todo] [data-board-new-todo]")).not.toBeNull();
      });

      it("keeps a new todo that is half written, without its focus, until N asks for it", async () => {
        const title = () => $("[data-board-new-todo] input[type=text]") as HTMLInputElement;
        await click(buttonNamed("New todo"));
        expect(document.activeElement).toBe(title());
        await type(title(), "Write the brief");
        link().focus();
        await click(link());
        await click(buttonNamed("Back to the Board")); await frame(); await drain();
        expect(document.activeElement).toBe(link());
        expect(title().value).toBe("Write the brief");
        await click(link());
        await key(document.body, "n"); await frame();
        expect(screen()).toBeNull();
        expect(title().value).toBe("Write the brief");
        expect(document.activeElement).toBe(title());
        await click(buttonNamed("Cancel"));
        await click(buttonNamed("New todo"));
        expect(title().value).toBe("");
      });

      it("goes to the columns when the window grows wide, with the focus on the goal", async () => {
        await click(link());
        media(false);
        await mount(); await frame(); await drain();
        expect(screen()).toBeNull();
        expect(document.querySelectorAll("[data-board-column]")).toHaveLength(4);
        expect(box().contains(document.activeElement)).toBe(true);
        expect(JSON.stringify(window.history.state)).toBe(before);
        media(true);
        await mount();
        expect(list()).not.toBeNull();
      });

      it("opens a card that another page asked for, and returns to the goal only for its part", async () => {
        await click(link());
        await act(async () => { requestBoardCard("handoff:c"); });
        expect($("[data-board-panel]")).not.toBeNull();
        await click(buttonNamed("Close"));
        expect(screen()).not.toBeNull();
        await act(async () => { requestBoardCard("thread:alone"); }); await drain();
        expect($("[data-board-panel]")!.textContent).toContain("Title thread:alone");
        expect(JSON.stringify(window.history.state)).toBe(before);
        await click(buttonNamed("Close"));
        expect(list()).not.toBeNull();
      });

      it("opens the next goal at its top", async () => {
        server.cards = [...(server.cards as BoardCard[]), card("goal:h", { kind: "goal", title: "Second" }), card("handoff:z", { kind: "handoff", parentCardId: "goal:h" })];
        await act(async () => { await loadBoard(); });
        const rowsBox = () => screen()!.querySelector<HTMLElement>(".overflow-y-auto")!;
        await click(link());
        await scrollTo(rowsBox(), 90);
        await click(buttonNamed("Back to the Board"));
        await click($("[data-board-goal='goal:h'] button"));
        expect(screen()!.querySelector("h2")!.textContent).toBe("Second");
        expect(rowsBox().scrollTop).toBe(0);
      });

      it("adds no history entry for a card outside a goal", async () => {
        await click($("[data-board-card='thread:alone']"));
        expect($("[data-board-panel]")).not.toBeNull();
        expect(JSON.stringify(window.history.state)).toBe(before);
      });

      it("hides Coming up on the screen of a goal", async () => {
        server.strip = { comingUp: [], comingUpMore: 0, runsNow: [] };
        await act(async () => { await loadBoard(); });
        expect($("[data-board-coming-up]")).not.toBeNull();
        await click(link());
        expect($("[data-board-coming-up]")).toBeNull();
        await click(buttonNamed("Back to the Board"));
        expect($("[data-board-coming-up]")).not.toBeNull();
      });
    });

    it("says that it still works when the bots go on after the parts so far", async () => {
      await show([goal("working", 2, 2), part("a", done), part("b", done)]);
      expect(summary()).toBe("2 of 2 done · Working…");
    });

    it("puts a conversation at rest after the hand-offs", async () => {
      await show([goal("todo", 0, 1), card("thread:root", { parentCardId: "goal:g", idle: true }), part("a", { column: "todo", state: "queued" })]);
      expect(rows()).toEqual(["handoff:a", "thread:root"]);
      expect($("[data-board-card='handoff:a']")!.textContent).toContain("Up next");
    });

    it("opens a part by the keyboard with its own actions, and gives the focus back", async () => {
      await show([goal("needs-you", 0, 5), ...["a", "b", "c", "d"].map((id) => part(id)), part("q", asks)]);
      expect(box().querySelector("h3 button, h3[tabindex]")).toBeNull();
      const stops = [...box().querySelectorAll<HTMLElement>("button, [tabindex]")];
      expect(stops).toHaveLength(5);
      expect(stops.every((stop) => stop.tagName === "BUTTON" && stop.tabIndex === 0)).toBe(true);
      const row = $("[data-board-card='handoff:q']")!;
      row.focus();
      await click(row);
      expect(buttonNamed("Open conversation")).not.toBeNull();
      await click(buttonNamed("Move to Done"));
      expect(server.calls.find((call) => call.path === "/api/board/close")?.body).toEqual({ cardId: "handoff:q" });
      await key($("[data-board-panel]")!, "Escape");
      expect(document.activeElement).toBe($("[data-board-card='handoff:q']"));
    });

    it("stays whole when the Board shows one bot that has a part in it, and every part opens", async () => {
      await show([goal("needs-you", 1, 2, { botId: "" }), part("a", done), part("b", { ...asks, botId: "cleo" })]);
      await act(async () => { setBoardFilter("scout"); });
      expect(rows()).toEqual(["handoff:b", "handoff:a"]);
      await click($("[data-board-card='handoff:b']"));
      expect($("[data-board-panel]")!.textContent).toContain("Which price?");
      server.cards = [goal("working", 0, 1, { botId: "scout" }), part("a", { botId: "cleo" })];
      await act(async () => { await loadBoard(); });
      expect(rows()).toEqual(["handoff:a"]);
      await act(async () => { setBoardFilter("nobody"); });
      expect($("[data-board-goal]")).toBeNull();
    });

    it("lists each part under its own bot in the By bot view", async () => {
      await show([goal("needs-you", 0, 2), part("a"), part("b", { ...asks, botId: "cleo" })]);
      await click($("[data-board-view=bybot]"));
      expect($("[data-board-goal]")).toBeNull();
      expect($("[data-board-card='goal:g']")).toBeNull();
      expect($("[data-board-bot-row=scout] [data-board-card='handoff:a']")).not.toBeNull();
      expect($("[data-board-bot-row=cleo] [data-board-card='handoff:b']")).not.toBeNull();
    });

    describe("that waits for other parts", () => {
      const next = { column: "todo", state: "queued", group: "next" } as const;
      const failed = { column: "needs-you", state: "failed", error: "No access" } as const;
      const blocked = { column: "needs-you", state: "needs-input", question: "Not started, because earlier work was not done.", brief: "Write it up" } as const;
      const rowText = (id: string) => $(`[data-board-card='handoff:${id}']`)!.textContent;
      const panel = () => $("[data-board-panel]")!;
      const openPart = (id: string) => click($(`[data-board-card='handoff:${id}']`));
      const posts = () => server.calls.filter((call) => call.body && call.path.startsWith("/api/board/"));
      const showBlocked = () => show([goal("needs-you", 0, 2), part("a", { ...failed, title: "Research" }), part("b", { ...blocked, title: "Write", botId: "cleo", waitsFor: ["handoff:a"], notDone: ["Research"] })]);

      it("names the one it waits for, and says it is next once that is done", async () => {
        const waiting = part("b", { ...next, title: "Write", botId: "cleo", waitsFor: ["handoff:a"] });
        await show([goal("working", 0, 2), part("a", { title: "Research" }), waiting]);
        expect(rowText("b")).toBe("CleoWaits for: ResearchWrite");
        await openPart("b");
        expect(panel().textContent).toContain("Waits forResearch");
        expect(buttonNamed("Start it anyway")).toBeNull();
        server.cards = [goal("todo", 1, 2), part("a", { ...done, title: "Research" }), waiting];
        await act(async () => { await loadBoard({ background: true }); });
        expect(rowText("b")).toBe("CleoUp nextWrite");
        server.cards = [goal("todo", 1, 2), part("a", { ...done, title: "Research" }), { ...waiting, waitsFor: [] }];
        await act(async () => { await loadBoard({ background: true }); });
        expect(rowText("b")).toBe("CleoUp nextWrite");
        expect(panel().textContent).not.toContain("Waits for");
      });

      it("names the first of several and counts the rest, without one that is not on the Board", async () => {
        await show([goal("working", 0, 4), part("a", { title: "Research" }), part("c", { title: "Prices" }), part("d", { title: "" }),
          part("b", { ...next, title: "Write", botId: "cleo", waitsFor: ["handoff:a", "handoff:c", "handoff:d", "handoff:gone"] })]);
        expect(rowText("b")).toBe("CleoWaits for: Research and 2 moreWrite");
        expect(document.body.textContent).not.toContain("handoff:gone");
        await openPart("b");
        expect([...panel().querySelectorAll("section p")].map((one) => one.textContent)).toContain("Research\nPrices\nNew conversation");
      });

      it("names a part of another bot when the Board shows one bot, also by bot", async () => {
        server.cards = [part("a", { title: "Research", parentCardId: undefined }), part("b", { ...next, title: "Write", botId: "cleo", waitsFor: ["handoff:a"], parentCardId: undefined })];
        setBoardFilter("cleo");
        await mount(); await settle();
        expect($("[data-board-card='handoff:a']")).toBeNull();
        expect(rowText("b")).toContain("Waits for: Research");
        await click(buttonNamed("By bot"));
        expect(rowText("b")).toContain("Waits for: Research");
      });

      it("says which one was not done and starts it anyway", async () => {
        await showBlocked();
        expect(rowText("b")).toBe("CleoNot startedNot done: Research");
        await openPart("b");
        expect(panel().textContent).toContain("This wasn't doneResearch");
        expect(panel().textContent).toContain("Write it up");
        expect(buttonNamed("Move to Done")).toBeNull();
        const start = buttonNamed("Start it anyway")!;
        expect(start.tagName).toBe("BUTTON");
        start.focus();
        server.cards = [goal("working", 0, 2), part("a", { ...failed, title: "Research" }), part("b", { title: "Write", botId: "cleo" })];
        let answered = () => {};
        server.boardWait = new Promise<void>((resolve) => { answered = resolve; });
        await act(async () => { start.click(); start.click(); });
        await settle();
        await click(start);
        server.boardWait = null;
        await act(async () => { answered(); });
        await settle();
        expect(posts()).toEqual([{ path: "/api/board/move", body: { cardId: "handoff:b", column: "working" } }]);
        expect($("p[role=status]")!.textContent).toBe("Started.");
        expect(buttonNamed("Start it anyway")).toBeNull();
        expect(document.activeElement).toBe(panel().querySelector("header button"));
        await key(document.activeElement as HTMLElement, "Escape");
        expect(document.activeElement).toBe($("[data-board-card='handoff:b']"));
      });

      it("closes it, and the focus stays on the goal", async () => {
        await showBlocked();
        $("[data-board-card='handoff:b']")!.focus();
        await openPart("b");
        buttonNamed("Close it")!.focus();
        server.cards = [goal("needs-you", 0, 1), part("a", { ...failed, title: "Research" })];
        await click(buttonNamed("Close it"));
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
        expect(posts()).toEqual([{ path: "/api/board/close", body: { cardId: "handoff:b" } }]);
        expect($("p[role=status]")!.textContent).toBe("Closed.");
        expect($("[data-board-panel]")).toBeNull();
        expect(document.activeElement).toBe($("[data-board-card='handoff:a']"));
      });

      it("keeps both choices when the change fails", async () => {
        server.closeFails = true;
        await showBlocked();
        await openPart("b");
        await click(buttonNamed("Close it"));
        expect($("[role=alert]")!.textContent).toBe("Couldn't move this card. Try again.");
        expect(buttonNamed("Start it anyway")).not.toBeNull();
        server.closeFails = false;
        await click(buttonNamed("Close it"));
        expect(posts()).toHaveLength(2);
        expect($("[role=alert]")).toBeNull();
      });

      it("changes another card while the Board is still read after the first change", async () => {
        await show([goal("needs-you", 0, 2), ...["b", "c"].map((id) => part(id, { ...blocked, waitsFor: [] }))]);
        let answered = () => {};
        server.boardWait = new Promise<void>((resolve) => { answered = resolve; });
        for (const id of ["b", "c"]) {
          await openPart(id);
          await click(buttonNamed("Start it anyway"));
        }
        expect(posts().map((call) => call.body!.cardId)).toEqual(["handoff:b", "handoff:c"]);
        server.boardWait = null;
        await act(async () => { answered(); });
      });

      it("offers no choice to someone who only views the bot", async () => {
        const scout = BOTS[1] as { yourAccess?: string };
        scout.yourAccess = "view";
        try {
          await showBlocked();
          await openPart("b");
          expect(panel().textContent).toContain("Not started");
          expect(buttonNamed("Start it anyway")).toBeNull();
          expect(buttonNamed("Close it")).toBeNull();
        } finally {
          delete scout.yourAccess;
        }
      });

      it("shows the choice once when the Inbox has its question too", async () => {
        await show([goal("needs-you", 0, 1), part("b", { ...blocked, botId: "cleo", threadId: "scout-main", waitsFor: [] })]);
        await openPart("b");
        await settle();
        expect($("[data-inbox-answer-kind]")).toBeNull();
      });

      it("moves the focus to New todo when the goal goes with its last part", async () => {
        await show([goal("needs-you", 0, 1), part("b", { ...blocked, botId: "cleo", waitsFor: [] }), card("thread:w1")]);
        await openPart("b");
        buttonNamed("Close it")!.focus();
        server.cards = [card("thread:w1")];
        await click(buttonNamed("Close it"));
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
        expect(document.activeElement).toBe(buttonNamed("New todo"));
      });

      it("names stopped work that has no card, and counts the rest", async () => {
        await show([goal("needs-you", 0, 1), part("b", { ...blocked, title: "Write", botId: "cleo", waitsFor: ["handoff:x", "handoff:y"], notDone: ["Research", ""] })]);
        expect(rowText("b")).toBe("CleoNot startedNot done: Research and 1 more");
        await openPart("b");
        expect(panel().textContent).toContain("This wasn't doneResearch\nNew conversation");
      });

      it("shows the question when the server names no work", async () => {
        await show([goal("needs-you", 0, 1), part("b", { ...blocked, title: "Write", botId: "cleo", waitsFor: [], notDone: [] })]);
        expect(rowText("b")).toBe("CleoNot startedNot started, because earlier work was not done.");
        await openPart("b");
        expect(panel().textContent).toContain("Not started, because earlier work was not done.");
      });
    });

    it("shows a part as a card of its own when its goal is not there", async () => {
      await show([part("a")]);
      expect($("[data-board-column=working] [data-board-card='handoff:a']")!.textContent).toContain("Title handoff:a");
    });
  });

  it("marks a thread that is not tracked with a dashed border while it waits for the person", async () => {
    const waits = { column: "needs-you", state: "waiting-on-you" } as const;
    server.cards = [
      card("thread:loose", { ...waits, untracked: true }),
      card("thread:tracked", waits),
      card("thread:shut", { column: "done", state: "closed", untracked: true }),
    ];
    await mount(); await settle();
    const [loose, tracked, shut] = ["loose", "tracked", "shut"].map((id) => $(`[data-board-card='thread:${id}']`)!);
    expect(loose!.className).toContain("border-dashed");
    expect(loose!.textContent).toContain("Not tracked · here until you answer");
    expect(loose!.textContent).not.toContain("Waiting on you");
    expect(tracked!.className).not.toContain("border-dashed");
    expect(tracked!.textContent).toContain("Waiting on you");
    expect(shut!.className).not.toContain("border-dashed");
    expect(shut!.textContent).not.toContain("Not tracked");
    await click($("[data-board-view=bybot]"));
    expect($("[data-board-card='thread:loose']")!.parentElement!.className).toContain("border-dashed");
    expect($("[data-board-card='thread:tracked']")!.parentElement!.className).not.toContain("border-dashed");
  });

  describe("when everything is done", () => {
    const done = (id: string, patch: Partial<BoardCard> = {}) => card(`thread:${id}`, { column: "done", state: "completed", ...patch });
    const note = () => $("[data-board-column=needs-you] [data-board-all-done]")?.textContent ?? null;
    const show = async (cards: BoardCard[], needs: NeedsYouItem[] | null = []) => {
      server.cards = cards;
      setNeedsYou(needs);
      await mount(); await settle();
    };

    it("says in Needs you that nothing needs the person, and how much finished today", async () => {
      await show([done("a"), done("b"), done("c"), done("old", { updatedAt: Date.now() - 48 * 3_600_000 })]);
      expect(note()).toBe("Nothing needs you. 3 things finished today.");
      expect($("[data-board-card='thread:a']")).not.toBeNull();
    });

    it("counts one thing, and leaves the count out when nothing finished today", async () => {
      await show([done("a")]);
      expect(note()).toBe("Nothing needs you. 1 thing finished today.");
      server.cards = [done("old", { updatedAt: Date.now() - 48 * 3_600_000 })];
      await act(async () => { await loadBoard(); });
      expect(note()).toBe("Nothing needs you.");
    });

    it("does not count a conversation that only rested, and says when its last message was", async () => {
      const rested = done("r", { rested: true, updatedAt: Date.now() - 1_000 });
      await show([done("a"), rested]);
      expect(note()).toBe("Nothing needs you. 1 thing finished today.");
      expect($("[data-board-card='thread:r']")!.textContent).toContain("Nothing running · last message 3 days ago");
      server.cards = [rested];
      await act(async () => { await loadBoard(); });
      expect(note()).toBe("Nothing needs you.");
      await click(buttonNamed("By bot"));
      expect($("[data-board-done-today]")).toBeNull();
    });

    it("does not say so while work is open, a need has no card, or the needs are not known", async () => {
      await show([done("a"), card("thread:w")]);
      expect(note()).toBeNull();
      server.cards = [done("a")];
      await act(async () => { await loadBoard(); });
      expect(note()).not.toBeNull();
      await act(async () => { setNeedsYou([{ kind: "signed-out", id: "s", at: 1, instanceId: "claude", botIds: ["cleo"] }]); });
      expect(note()).toBeNull();
      await act(async () => { setNeedsYou(null); });
      expect(note()).toBeNull();
    });

    it("does not say so for one bot while another bot's card needs the person", async () => {
      await show([done("a"), card("thread:n", { botId: "cleo", column: "needs-you", state: "waiting-on-you" })]);
      await act(async () => { setBoardFilter("scout"); });
      expect($("[data-board-card='thread:a']")).not.toBeNull();
      expect(note()).toBeNull();
    });
  });

  it("shows one line and a New todo button when nothing is on the Board", async () => {
    server.cards = [];
    await mount(); await settle();
    expect($("[data-board-empty]")!.textContent).toContain("When a bot starts work for you, it shows up here. You don't need to set anything up.");
    expect($("[data-board-column]")).toBeNull();
    expect([...document.querySelectorAll("button")].filter((one) => one.textContent?.includes("New todo"))).toHaveLength(1);
  });

  it("filters by bot", async () => {
    await mount(); await settle();
    await click(buttonNamed("Show work for"));
    await click([...document.querySelectorAll<HTMLElement>("[role=menuitemradio]")].find((one) => one.textContent === "Cleo")!);
    expect([...document.querySelectorAll("[data-board-card]")].map((one) => (one as HTMLElement).dataset.boardCard).sort()).toEqual(["thread:w2"]);
  });

  it("says that the chosen bot has no work when only other bots have some", async () => {
    server.cards = [card("thread:w1")];
    await mount(); await settle();
    await act(async () => { setBoardFilter("cleo"); });
    expect($("[data-board-empty]")!.textContent).toContain("Cleo has no work on the Board now.");
    expect($("[data-board-empty]")!.textContent).not.toContain("When a bot starts work for you");
  });

  it("offers a retry when the Board cannot load", async () => {
    server.loadFails = true;
    await mount(); await settle();
    expect($("[role=alert]")!.textContent).toContain("Couldn't load the Board.");
    server.loadFails = false;
    await click(buttonNamed("Try again")); await settle();
    expect($("[data-board-column]")).not.toBeNull();
  });

  it("does not read the Board after a stop once the page is closed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await mount();
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      await click($("[data-board-card='thread:w1']"));
      await click(buttonNamed("Stop"));
      const reads = () => server.calls.filter((call) => call.path === "/api/board?goals=1").length;
      const before = reads();
      act(() => root.unmount());
      await vi.advanceTimersByTimeAsync(1_000);
      expect(reads()).toBe(before);
    } finally { vi.useRealTimers(); }
  });
});

describe("Coming up on the Board", () => {
  const at = new Date(); at.setHours(23, 58, 0, 0);
  const comingUp = [{ routineId: "rt1", name: "Morning brief", botId: "scout", at: at.getTime() }, { routineId: "rt2", name: "Report", botId: "cleo", at: at.getTime() + 8 * 3_600_000 }];
  const strip = () => $("[data-board-coming-up]");

  it("shows no strip for an older server", async () => {
    await mount(); await settle();
    expect(strip()).toBeNull();
  });

  it("lists the next runs with time, bot and name, opens one, and opens the calendar for the rest", async () => {
    server.strip = { comingUp, comingUpMore: 4, runsNow: [] };
    await mount(); await settle();
    const items = [...document.querySelectorAll<HTMLElement>("[data-board-coming-up-item]")];
    expect(items.map((item) => item.textContent)).toEqual([expect.stringMatching(/^11:58\sPM.*ScoutMorning brief$/), expect.stringMatching(/^Tomorrow, 7:58\sAM.*CleoReport$/)]);
    await click(items[0]!);
    expect(dispatch).toHaveBeenCalledWith({ type: "showRoutines", routineId: "rt1" });
    await click(buttonNamed("+4 more today"));
    expect(dispatch).toHaveBeenCalledWith({ type: "showRoutines", view: "calendar" });
  });

  it("shows a run that is going with a spinner before the planned ones, and a queued run without one", async () => {
    server.strip = { comingUp, comingUpMore: 0, runsNow: [
      { runId: "r1", routineId: "rt1", name: "Digest", botId: "scout", threadId: "run-thread", state: "running", at: 1 },
      { runId: "r2", routineId: "rt9", name: "Sync", botId: "cleo", state: "queued", at: 1 },
    ] };
    await mount(); await settle();
    const [running, queued] = [$("[data-board-run-now=running]")!, $("[data-board-run-now=queued]")!];
    expect(running.textContent).toContain("Now");
    expect(running.querySelector(".animate-spin")).not.toBeNull();
    expect(queued.textContent).toContain("Waiting its turn");
    expect(queued.querySelector(".animate-spin")).toBeNull();
    expect(strip()!.querySelector("li button")).toBe(running);
    expect(strip()!.textContent).not.toContain("more today");
    await click(queued);
    expect(dispatch).toHaveBeenCalledWith({ type: "showRoutines", routineId: "rt9" });
    dispatch.mockClear();
    await click(running);
    expect(JSON.stringify(dispatch.mock.calls)).toContain("run-thread");
  });

  it("says when nothing is planned, also on an empty Board, and starts a new automation", async () => {
    server.cards = [];
    server.strip = { comingUp: [], comingUpMore: 0, runsNow: [] };
    await mount(); await settle();
    expect($("[data-board-empty]")).not.toBeNull();
    expect(strip()!.textContent).toContain("No routines in the next 24 h");
    await click(buttonNamed("Make one"));
    expect(dispatch).toHaveBeenCalledWith({ type: "showRoutines", view: "list" });
    clearPageRequests();
  });

  it("stays above the list of a narrow window and above the By bot view, and scrolls sideways", async () => {
    media(true);
    server.strip = { comingUp, comingUpMore: 0, runsNow: [] };
    await mount(); await settle();
    expect(strip()!.compareDocumentPosition($("[data-board-list]")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(strip()!.querySelector("ul")!.className).toContain("overflow-x-auto");
    await click(buttonNamed("By bot"));
    expect(strip()).not.toBeNull();
  });

  it("gives its room to an open card on a narrow window", async () => {
    media(true);
    server.strip = { comingUp, comingUpMore: 0, runsNow: [] };
    await mount(); await settle();
    await click($("[data-board-card='thread:n']"));
    expect($("[data-board-panel]")).not.toBeNull();
    expect(strip()).toBeNull();
  });

  it("reads the Board again when the next planned time has passed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      server.strip = { comingUp: [{ ...comingUp[0]!, at: Date.now() + 60_000 }], comingUpMore: 0, runsNow: [] };
      await mount();
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const reads = () => server.calls.filter((call) => call.path === "/api/board?goals=1").length;
      const before = reads();
      await act(async () => { await vi.advanceTimersByTimeAsync(59_000); });
      expect(reads()).toBe(before);
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
      expect(reads()).toBe(before + 1);
    } finally { vi.useRealTimers(); }
  });
});

describe("the Board on a narrow window", () => {
  const groups = () => [...document.querySelectorAll<HTMLElement>("[data-board-list-group]")];
  const headings = () => groups().map((group) => group.querySelector("h2")!.textContent);
  const day = 24 * 3_600_000;
  const cardIds = (box: Element) => [...box.querySelectorAll<HTMLElement>("[data-board-card], [data-board-goal]")]
    .filter((one) => !one.parentElement!.closest("[data-board-goal]")).map((one) => one.dataset.boardCard ?? one.dataset.boardGoal);

  it("shows one list, grouped, with what needs the person first", async () => {
    media(true);
    server.cards = [...CARDS, card("thread:old", { column: "done", state: "completed", updatedAt: Date.now() - 2 * day }),
      card("thread:rested", { column: "done", state: "completed", rested: true })];
    await mount(); await settle();
    expect(headings()).toEqual(["Needs you", "Working", "To do", "Done today", "Done earlier"]);
    expect(groups().map((group) => document.getElementById(group.getAttribute("aria-labelledby")!)!.textContent)).toEqual(headings());
    expect($("[role=tablist], [role=tab], [role=tabpanel]")).toBeNull();
    expect(cardIds(groups()[4]!)).toEqual(["thread:old", "thread:rested"]);
  });

  it("leaves out a group without cards, and shows To do for a new todo", async () => {
    media(true);
    server.cards = [card("thread:w"), card("thread:n", { column: "needs-you", state: "needs-input" })];
    await mount(); await settle();
    expect(headings()).toEqual(["Needs you", "Working"]);
    await click(buttonNamed("New todo"));
    expect(headings()).toEqual(["Needs you", "Working", "To do"]);
    expect($("[data-board-list-group=todo] [data-board-new-todo]")).not.toBeNull();
  });

  it("says at the top of the list that nothing needs the person", async () => {
    media(true);
    act(() => setNeedsYou([]));
    server.cards = [card("thread:d", { column: "done", state: "completed" })];
    await mount(); await settle();
    expect($("[data-board-list]")!.firstElementChild!.textContent).toBe("Nothing needs you. 1 thing finished today.");
    expect(headings()).toEqual(["Done today"]);
  });

  it("has the same cards in the same order as the columns of a wide window", async () => {
    server.todos = TODOS;
    server.cards = [...CARDS, ...TODO_CARDS, card("thread:old", { column: "done", state: "completed", updatedAt: Date.now() - 2 * day }),
      card("goal:g", { kind: "goal", column: "working", children: { done: 0, total: 1 } }), card("handoff:p", { kind: "handoff", parentCardId: "goal:g" })];
    await mount(); await settle();
    const wide = Object.fromEntries([...document.querySelectorAll<HTMLElement>("[data-board-column]")].map((column) => [column.dataset.boardColumn, cardIds(column)]));
    const summary = $("[data-board-goal-summary]")!.textContent;
    act(() => root.unmount());
    root = createRoot(document.body.appendChild(document.createElement("div")));
    media(true);
    await mount(); await settle();
    const ids = (...names: string[]) => names.flatMap((name) => cardIds($(`[data-board-list-group=${name}]`)!));
    expect({ todo: ids("todo"), working: ids("working"), "needs-you": ids("needs-you"), done: ids("done-today", "done-earlier") }).toEqual(wide);
    expect(wide.todo).toHaveLength(4);
    expect(wide.working).toHaveLength(4);
    expect(wide.done).toHaveLength(2);
    expect($("[data-board-goal-summary]")!.textContent).toBe(summary);
  });

  it("keeps its place in the list while a card is open", async () => {
    media(true);
    await mount(); await settle();
    const list = $("[data-board-list]")!;
    await act(async () => { list.scrollTop = 120; list.dispatchEvent(new Event("scroll")); });
    await click($("[data-board-card='handoff:h']"));
    expect($("[data-board-list]")).toBeNull();
    await click(buttonNamed("Close"));
    expect($("[data-board-list]")!.scrollTop).toBe(120);
  });

  it("keeps the By bot view", async () => {
    media(true);
    server.cards = [...CARDS, card("goal:g", { kind: "goal" }), card("handoff:p", { kind: "handoff", parentCardId: "goal:g" })];
    await mount(); await settle();
    await click($("[data-board-view=bybot]"));
    expect($("[data-board-list], [data-board-goal]")).toBeNull();
    expect($("[data-board-bot-row=scout] [data-board-card='handoff:p']")).not.toBeNull();
    expect($("[data-board-bot-row=cleo] [data-board-card='thread:w2']")).not.toBeNull();
  });
});

describe("the Board with todos", () => {
  beforeEach(() => { server.todos = TODOS; server.cards = [...CARDS, ...TODO_CARDS]; });

  it("groups To do into Open and Up next, with a line under each todo", async () => {
    await mount(); await settle();
    const groups = [...document.querySelectorAll<HTMLElement>("[data-board-column=todo] [data-board-group]")].map((one) => one.dataset.boardGroup);
    expect(groups).toEqual(["open", "next"]);
    expect($("[data-board-card='todo:o']")!.textContent).toContain("Cleo is picking a bot…");
    expect($("[data-board-card='todo:b']")!.textContent).toContain("Up next · 2nd in line");
    expect($("[data-board-column=todo] h3")!.textContent).toBe("Open");
  });

  it("shows who picks bots and changes it from the picker menu", async () => {
    await mount(); await settle();
    const pill = $("[data-ui='board.picker'] button, button[data-ui='board.picker']") ?? buttonNamed("Cleo picks bots");
    expect(pill!.textContent).toContain("Cleo picks bots");
    await click(pill);
    const rows = [...document.querySelectorAll<HTMLElement>("[role=menuitemradio]")];
    expect(rows.map((one) => one.textContent).join("|")).toContain("Nobody");
    await click(rows.find((one) => one.textContent?.includes("Nobody"))!); await settle();
    expect(server.calls.find((call) => call.path === "/api/todos/picker")?.body).toEqual({ botId: null });
  });

  it("adds a todo from the inline form, says so, and Undo deletes it", async () => {
    await mount(); await settle();
    await click(buttonNamed("New todo"));
    const form = $("[data-board-new-todo]")!;
    await type(form.querySelector<HTMLInputElement>("input[type=text]")!, "Write the brief");
    await click(buttonNamed("Add todo")); await settle();
    expect(server.calls.find((call) => call.path === "/api/todos" && call.body)?.body).toMatchObject({ todos: [{ title: "Write the brief" }] });
    expect($("[data-board-new-todo]")).toBeNull();
    const toast = toasts.list.at(-1)!;
    expect(toast.text).toBe("Todo added.");
    await act(async () => { toast.actions![0]!.run(); }); await settle();
    expect(toast.actions![0]!.label).toBe("Undo");
    expect(server.calls.some((call) => call.path === "/api/todos/t-new")).toBe(true);
  });

  describe("adding a todo quickly", () => {
    const chiefBots = [bot("scout", "Scout"), bot("cleo", "Cleo"), { ...bot("robin", "Robin"), chiefOfStaff: true } as Bot];
    const mountWith = (bots: Bot[]) => act(async () => {
      root.render(createElement(StoreContext.Provider,
        { value: { state: { ...initialState, bots, groups: [] } as AppState, dispatch, flushBotPatches: vi.fn(), refreshInstances: vi.fn(), refreshModels: vi.fn() } as never }, createElement(BoardPage)));
    });
    const botSelect = () => $("[data-board-new-todo] select[data-todo-bot]") as HTMLSelectElement;
    const pressN = (target: EventTarget = document.body) => act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key: "n", bubbles: true })); });

    it("starts a new todo for the Chief and lists the Chief first", async () => {
      await mountWith(chiefBots); await settle();
      await click(buttonNamed("New todo"));
      expect(botSelect().value).toBe("robin");
      expect([...botSelect().options].map((one) => one.textContent)).toEqual(["Any bot", "Robin", "Scout", "Cleo"]);
    });

    it("falls back to the bot used last, then to the first bot", async () => {
      await mountWith(BOTS); await settle();
      await click(buttonNamed("New todo"));
      expect(botSelect().value).toBe("scout");
      await type($("[data-board-new-todo] input[type=text]") as HTMLInputElement, "Write the brief");
      await act(async () => { botSelect().value = "cleo"; botSelect().dispatchEvent(new Event("change", { bubbles: true })); });
      await click(buttonNamed("Add todo")); await settle();
      await click(buttonNamed("New todo"));
      expect(botSelect().value).toBe("cleo");
    });

    it("adds a todo from the Add a todo row in To do, and Escape cancels", async () => {
      await mountWith(chiefBots); await settle();
      await click($("[data-board-column=todo] [data-board-add-row]"));
      const input = $("[data-board-new-todo] input[type=text]") as HTMLInputElement;
      expect($("[data-board-add-row]")).toBeNull();
      await key(input, "Escape");
      expect($("[data-board-new-todo]")).toBeNull();
      await click($("[data-board-add-row]"));
      await type($("[data-board-new-todo] input[type=text]") as HTMLInputElement, "Plan the week");
      await key($("[data-board-new-todo] input[type=text]")!, "Enter"); await settle();
      expect(server.calls.find((call) => call.path === "/api/todos" && call.body)?.body).toMatchObject({ todos: [{ title: "Plan the week", botId: "robin" }] });
    });

    it("opens the new todo form with N, but not while typing", async () => {
      await mountWith(chiefBots); await settle();
      await pressN();
      expect($("[data-board-new-todo]")).not.toBeNull();
      await click(buttonNamed("Cancel"));
      const field = document.body.appendChild(document.createElement("input"));
      await pressN(field);
      expect($("[data-board-new-todo]")).toBeNull();
    });
  });

  it("cannot send a todo twice when the form leaves the screen while the todo is on its way", async () => {
    let arrive = () => {};
    server.todoWait = new Promise((resolve) => { arrive = resolve; });
    media(true);
    await mount(); await settle();
    await click(buttonNamed("New todo"));
    await type($("[data-board-new-todo] input[type=text]") as HTMLInputElement, "Write the brief");
    await click(buttonNamed("Add todo"));
    await click($("[data-board-card='handoff:h']"));
    expect($("[data-board-new-todo]")).toBeNull();
    await key($("[data-board-panel]")!, "Escape");
    expect(($("[data-board-new-todo] input[type=text]") as HTMLInputElement).value).toBe("Write the brief");
    await click($("[data-board-new-todo] button[type=submit]"));
    await act(async () => arrive()); await settle();
    expect(server.calls.filter((call) => call.path === "/api/todos" && call.body)).toHaveLength(1);
    expect($("[data-board-new-todo]")).toBeNull();
  });

  it.each([false, true])("leaves the next form alone when the todo of a cancelled form arrives late (fails: %s)", async (fails) => {
    let arrive = () => {};
    server.todoWait = new Promise((resolve) => { arrive = resolve; });
    server.todoFails = fails;
    await mount(); await settle();
    const title = () => $("[data-board-new-todo] input[type=text]") as HTMLInputElement;
    await click(buttonNamed("New todo"));
    await type(title(), "Write the brief");
    await click(buttonNamed("Add todo"));
    await click(buttonNamed("Cancel"));
    await click(buttonNamed("New todo"));
    await type(title(), "Plan the week");
    await act(async () => arrive()); await settle();
    expect(title().value).toBe("Plan the week");
    expect($("[data-board-new-todo] [role=alert]")!.textContent).toBe("");
  });

  it("starts a follow-up in place of a half-typed todo", async () => {
    server.todos = [todo("d", { status: "done" })];
    server.cards = [todoCard("d", { column: "done", state: "completed", group: undefined, place: undefined })];
    await mount(); await settle();
    await click(buttonNamed("New todo"));
    await type($("[data-board-new-todo] input[type=text]") as HTMLInputElement, "Half typed");
    await click($("[data-board-card='todo:d']"));
    await click(buttonNamed("Make a follow-up todo"));
    expect(($("[data-board-new-todo] input[type=text]") as HTMLInputElement).value).toContain("Todo d");
  });

  it("keeps the text and offers a retry when adding fails", async () => {
    server.todoFails = true;
    await mount(); await settle();
    await click(buttonNamed("New todo"));
    const input = $("[data-board-new-todo] input[type=text]") as HTMLInputElement;
    await type(input, "Write the brief");
    await click(buttonNamed("Add todo")); await settle();
    expect(($("[data-board-new-todo] input[type=text]") as HTMLInputElement).value).toBe("Write the brief");
    expect($("[data-board-new-todo] [role=alert]")!.textContent).toContain("Couldn't add the todo. Try again.");
  });

  describe("where users choose the bot for their own todos", () => {
    const own = "Here, you choose the bot for your own todos.";
    const unread = () => {
      server.todos = [todo("a"), todo("o", { botId: undefined, status: "needs-you", stuck: "unread" })];
      server.cards = [todoCard("a"), todoCard("o", { state: "unassigned", group: "open", botId: "", place: undefined })];
    };

    it("keeps what a user typed when the server asks for a bot, and then asks for it in the form", async () => {
      const select = () => $("[data-board-new-todo] select[data-todo-bot]") as HTMLSelectElement, add = () => buttonNamed("Add todo") as HTMLButtonElement;
      const choose = (value: string) => act(async () => { select().value = value; select().dispatchEvent(new Event("change", { bubbles: true })); });
      await mount(); await settle();
      await click(buttonNamed("New todo"));
      await type($("[data-board-new-todo] input[type=text]") as HTMLInputElement, "Write the brief");
      await choose("");
      expect(add().disabled).toBe(false);
      // An admin ended the trust in this user while the page was open.
      server.choosesBot = "you";
      server.todoRefusal = { errorKey: "serverError.todo.needsBot", errorCode: "SEI-CHAT-139" };
      await click(add()); await settle();
      const alert = () => $("[data-board-new-todo] [role=alert]")!.textContent;
      expect(alert()).toBe("Choose a bot for this todo. Here, users choose the bot for their own todos. (SEI-CHAT-139)");
      expect([($("[data-board-new-todo] input[type=text]") as HTMLInputElement).value, select().options[0]!.textContent, $("[data-todo-picker-hint]")!.textContent, add().disabled]).toEqual(["Write the brief", "Choose a bot…", own, true]);
      server.todoRefusal = null;
      await choose("cleo");
      expect([alert(), $("[data-todo-picker-hint]"), add().disabled]).toEqual(["", null, false]);
      await click(add()); await settle();
      expect(server.calls.filter((call) => call.path === "/api/todos" && call.body).at(-1)?.body).toMatchObject({ todos: [{ title: "Write the brief", botId: "cleo" }] });
      expect($("[data-board-new-todo]")).toBeNull();
    });

    it("tells a user to pick a bot for a todo without one, and offers no Any bot", async () => {
      server.choosesBot = "you";
      unread();
      await mount(); await settle();
      const waiting = $("[data-board-card='todo:o']")!.parentElement!;
      expect(waiting.textContent).toContain("Pick a bot for this todo.");
      expect(waiting.textContent).toContain("Choose a bot…");
      expect([Boolean(buttonNamed("You pick bots")), Boolean(buttonNamed("Cleo picks bots"))]).toEqual([true, false]);
      const rows = () => [...document.querySelectorAll<HTMLElement>("[role=menuitemradio]")].map((one) => one.textContent);
      await click($("[data-board-card='todo:a']")); await settle();
      await click(buttonNamed("Move to…"));
      expect(rows()).toEqual(["Scout", "Cleo"]);
      await click($("[data-board-card='todo:o']")); await settle();
      expect($("[data-todo-panel='o']")!.textContent).toContain("Open · pick a bot");
      expect($("[data-todo-panel='o']")!.textContent).toContain("Any bot · you pick");
      await click($("[data-board-view=bybot]"));
      expect($("[data-board-open-band]")!.textContent).toContain("Drag a todo to a bot.");
      expect($("[data-board-bot-row=cleo]")!.textContent).not.toContain("Picking a bot");
    });

    it("tells an admin that the bot leaves users' todos alone, who may still leave their own to it", async () => {
      server.choosesBot = "users";
      unread();
      await mount(); await settle();
      expect($("[data-board-card='todo:o']")!.textContent).toContain("Pick a bot for this todo.");
      await click(buttonNamed("Cleo picks bots"));
      expect(document.body.textContent).toContain("Here, users choose the bot for their own todos.");
      await click(buttonNamed("New todo"));
      expect(($("[data-board-new-todo] select[data-todo-bot]") as HTMLSelectElement).options[0]!.textContent).toBe("Any bot");
    });
  });

  it("opens a todo in its own panel with Start, Delete and a delete Undo", async () => {
    await mount(); await settle();
    await click($("[data-board-card='todo:a']")); await settle();
    const panel = $("[data-todo-panel='a']")!;
    expect(panel).not.toBeNull();
    expect(panel.textContent).toContain("Made by");
    expect(buttonNamed("Start now")).not.toBeNull();
    await click(buttonNamed("Delete")); await settle();
    expect(server.calls.some((call) => call.path === "/api/todos/a")).toBe(true);
    const toast = toasts.list.at(-1)!;
    expect(toast.text).toBe("Todo deleted.");
    await act(async () => { toast.actions![0]!.run(); }); await settle();
    expect(server.calls.some((call) => call.path === "/api/todos/a/restore")).toBe(true);
  });

  it("says why the server refused a new title or a move, where the server names the reason", async () => {
    server.todoRefusal = { error: "x", errorKey: "serverError.todo.repeats", errorCode: "SEI-CHAT-137" };
    const why = "Someone else made this repeating todo, so you can't change what it does. Add one of your own, or ask an admin. (SEI-CHAT-137)";
    await mount(); await settle();
    await click($("[data-board-card='todo:a']")); await settle();
    await click($("[data-todo-title]"));
    const input = $("[data-todo-panel='a'] input[type=text]") as HTMLInputElement;
    await type(input, "Another title");
    await key(input, "Enter"); await settle();
    expect($("[data-todo-panel='a'] [role=alert]")!.textContent).toBe(why);
    await click(buttonNamed("Move to…"));
    await click([...document.querySelectorAll<HTMLElement>("[role=menuitemradio]")].find((one) => one.textContent!.includes("Cleo"))!); await settle();
    expect(toasts.list.at(-1)!.text).toBe(why);
    server.todoRefusal = {};
    await key(input, "Enter"); await settle();
    expect($("[data-todo-panel='a'] [role=alert]")!.textContent).toBe("Couldn't save this change. Try again.");
  });

  it("opens the new todo form when another page asks, also before the Board is on the screen", async () => {
    clearPageRequests();
    requestPage("new-todo");
    await mount(); await settle();
    expect($("[data-board-new-todo]")).not.toBeNull();
    act(() => root.unmount());
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await mount(); await settle();
    expect($("[data-board-new-todo]")).toBeNull();
    await act(async () => { requestPage("new-todo"); });
    expect($("[data-board-new-todo]")).not.toBeNull();
  });

  it("opens the card another page asked for", async () => {
    requestBoardCard("todo:b");
    await mount(); await settle();
    expect($("[data-todo-panel='b']")).not.toBeNull();
  });

  it("remembers the Columns or By bot choice", async () => {
    await mount(); await settle();
    await click($("[data-board-view=bybot]"));
    expect($("[data-board-bot-row=scout]")).not.toBeNull();
    expect(localStorage.getItem("seira.board.view")).toBe("bybot");
    act(() => root.unmount());
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await mount(); await settle();
    expect($("[data-board-bot-row=scout]")).not.toBeNull();
  });

  describe("By bot", () => {
    beforeEach(async () => {
      try { localStorage.setItem("seira.board.view", "bybot"); } catch { /* none */ }
      await mount(); await settle();
    });

    it("shows one row per bot, with Up next numbered and the starts label", async () => {
      expect($("[data-board-bot-row=scout]")!.querySelector("[data-board-lane=next]")!.textContent).toContain("Todo a");
      expect($("[data-board-bot-row=scout] [data-board-starts]")!.textContent).toBe("Starts on its own");
      expect($("[data-board-open-band]")!.textContent).toContain("Todo o");
    });

    it("moves an open todo to a bot by drag, and Undo makes it open again", async () => {
      const data = new Map<string, string>();
      const transfer = { types: ["application/x-seira-todo"], setData: (k: string, v: string) => { data.set(k, v); }, getData: (k: string) => data.get(k) ?? "", effectAllowed: "", dropEffect: "" };
      const fire = (el: Element, type: string) => act(async () => { const e = new Event(type, { bubbles: true, cancelable: true }); Object.defineProperty(e, "dataTransfer", { value: transfer }); el.dispatchEvent(e); });
      await fire($("[data-board-card='todo:o']")!.parentElement!, "dragstart");
      await fire($("[data-board-bot-row=cleo]")!, "dragover");
      await fire($("[data-board-bot-row=cleo]")!, "drop"); await settle();
      const patch = server.calls.find((call) => call.path === "/api/todos/o" && call.body);
      expect(patch?.body).toMatchObject({ botId: "cleo" });
      const toast = toasts.list.at(-1)!;
      expect(toast.text).toBe("Cleo got “Todo o”.");
      await act(async () => { toast.actions![0]!.run(); }); await settle();
      expect(server.calls.filter((call) => call.path === "/api/todos/o" && call.body).at(-1)?.body).toEqual({ botId: null });
    });

    it("moves a todo down in line with Alt+ArrowDown, and Undo puts it back", async () => {
      const first = $("[data-board-card='todo:a']")!;
      await act(async () => { first.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true })); }); await settle();
      const patch = server.calls.find((call) => call.path === "/api/todos/a" && call.body);
      expect(patch?.body).toMatchObject({ botId: "scout", beforeId: null });
      const toast = toasts.list.at(-1)!;
      await act(async () => { toast.actions![0]!.run(); }); await settle();
      expect(server.calls.filter((call) => call.path === "/api/todos/a" && call.body).at(-1)?.body).toEqual({ botId: "scout", beforeId: "b" });
    });
  });
});
