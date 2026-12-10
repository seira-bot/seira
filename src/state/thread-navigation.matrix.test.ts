import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lastThreadOf, rememberLastThread } from "@/lib/last-thread";
import { initialState, reducer, type Action, type AppState, type Bot, type Group } from "./store";
import { chatOnScreen, openBotRow } from "./thread-navigation";

const memory = new Map<string, string>();
const task = (threadId: string, extra: Record<string, unknown> = {}) => ({ threadId, title: threadId, createdAt: 1, ...extra });

const botOf = (): Bot => ({
  id: "writer", name: "Writer", threadId: "main", mainThreadId: "main", messages: [], unread: false,
  tasks: [task("main"), task("x"), task("y")],
}) as unknown as Bot;
const otherBot = (): Bot => ({ id: "other", name: "Other", threadId: "o1", mainThreadId: "o1", messages: [], tasks: [task("o1")] }) as unknown as Bot;
const roomOf = (): Group => ({ id: "room", name: "Launch", threadId: "main", messages: [], tasks: [task("main"), task("x"), task("y")] }) as unknown as Group;

let state: AppState;
const record = () => {
  const shown = chatOnScreen(state);
  if (shown) rememberLastThread(shown.ownerId, shown.threadId);
};
// The store's own recording effect runs after every change; the server answers a thread switch at once.
const dispatch = (action: Action) => {
  state = reducer(state, action);
  if (action.type === "switchTask") state = reducer(state, { type: "taskSwitched", bot: { id: action.botId, threadId: action.threadId, messages: [] } } as unknown as Action);
  record();
};
const markUnread = (owner: "bots" | "groups", id: string, threadId: string) => {
  state = { ...state, [owner]: state[owner].map((item) => item.id !== id ? item : { ...item, tasks: item.tasks!.map((entry) => entry.threadId === threadId ? { ...entry, unread: true } : entry) }) } as AppState;
};

beforeEach(() => {
  memory.clear();
  vi.stubGlobal("localStorage", { getItem: (key: string) => memory.get(key) ?? null, setItem: (key: string, value: string) => void memory.set(key, value) });
  state = { ...initialState, bots: [botOf(), otherBot()], groups: [roomOf()], selectedId: "other", activeView: "chat" };
});
afterEach(() => vi.unstubAllGlobals());

const owners = [
  { owner: "bot chat", id: "writer", leaveTo: "other", click: (threadsShown: boolean) => openBotRow(dispatch, state.bots.find((bot) => bot.id === "writer")!, threadsShown),
    openX: (threadsShown: boolean) => { if (threadsShown) dispatch({ type: "select", id: "writer" }); dispatch({ type: "switchTask", botId: "writer", threadId: "x" }); }, mark: () => markUnread("bots", "writer", "y") },
  { owner: "room", id: "room", leaveTo: "other", click: () => dispatch({ type: "select", id: "room" }),
    openX: () => { dispatch({ type: "select", id: "room" }); state = { ...state, groups: state.groups.map((group) => ({ ...group, threadId: "x" })) }; record(); }, mark: () => markUnread("groups", "room", "y") },
];

describe.each(owners)("a click on a $owner", ({ id, leaveTo, click, openX, mark }) => {
  describe.each([{ mode: "Simple, threads hidden", shown: false }, { mode: "Advanced, threads shown", shown: true }])("in $mode", ({ shown }) => {
    it("lands on the thread left, twice, when another thread turns unread in between", () => {
      openX(shown);
      expect(chatOnScreen(state)).toEqual({ ownerId: id, threadId: "x" });
      dispatch({ type: "select", id: leaveTo });
      mark();
      click(shown);
      expect(chatOnScreen(state)).toEqual({ ownerId: id, threadId: "x" });
      dispatch({ type: "select", id: leaveTo });
      click(shown);
      expect(chatOnScreen(state)).toEqual({ ownerId: id, threadId: "x" });
      expect(lastThreadOf(id)).toBe("x");
    });
  });
});

describe("a click on a bot whose current thread moved without the person", () => {
  it.each([false, true])("returns to the thread the person left (threads shown: %s)", (shown) => {
    dispatch({ type: "switchTask", botId: "writer", threadId: "x" });
    dispatch({ type: "select", id: "other" });
    state = { ...state, bots: state.bots.map((bot) => bot.id === "writer" ? { ...bot, threadId: "y" } : bot) };
    openBotRow(dispatch, state.bots.find((bot) => bot.id === "writer")!, shown);
    expect(chatOnScreen(state)).toEqual({ ownerId: "writer", threadId: "x" });
  });
});
