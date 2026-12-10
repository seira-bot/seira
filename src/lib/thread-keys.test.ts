import { afterEach, describe, expect, it, vi } from "vitest";
import { attentionThread, handleThreadKey, keepsArrowKeys, shownOwnerIds, siblingThread, threadKey } from "./thread-keys";
import { SHORTCUT_GROUPS } from "./keyboard-shortcuts";
import type { AppState } from "@/state/store";
import { setTeamChats, type TeamChats } from "@/state/team-chats";
import { teamSideView, type TeamSide } from "@/state/team-side";

const key = (name: string, init: Partial<KeyboardEvent> = {}) =>
  ({ key: name, altKey: true, ctrlKey: false, metaKey: false, shiftKey: false, defaultPrevented: false, isComposing: false, target: null, ...init }) as KeyboardEvent;

const task = (threadId: string, init: Record<string, unknown> = {}) => ({ threadId, createdAt: Number(threadId.replace(/\D/g, "")) || 0, ...init });
const scout = { id: "scout", threadId: "s1", tasks: [task("s1"), task("s2"), task("s3", { routineRunId: "run" }), task("s4", { archivedAt: 9 })] };
const writer = { id: "writer", threadId: "w1", tasks: [task("w1"), task("w2", { unread: true }), task("w3", { activity: "waiting-on-you" })] };
const room = { id: "room", threadId: "r1", tasks: [task("r1"), task("r2", { unread: true })] };

describe("threadKey", () => {
  it("maps the Alt arrows and nothing else", () => {
    expect(threadKey(key("ArrowUp"))).toEqual({ kind: "sibling", step: -1 });
    expect(threadKey(key("ArrowDown"))).toEqual({ kind: "sibling", step: 1 });
    expect(threadKey(key("ArrowDown", { shiftKey: true }))).toEqual({ kind: "attention", step: 1 });
    expect(threadKey(key("ArrowLeft"))).toEqual({ kind: "history", step: -1 });
    expect(threadKey(key("ArrowRight"))).toEqual({ kind: "history", step: 1 });
    expect(threadKey(key("ArrowLeft", { shiftKey: true }))).toBeNull();
    expect(threadKey(key("ArrowUp", { altKey: false }))).toBeNull();
    expect(threadKey(key("ArrowUp", { ctrlKey: true }))).toBeNull();
    expect(threadKey(key("a"))).toBeNull();
  });
});

describe("siblingThread", () => {
  it("steps in the switcher's order and wraps, without routine runs or archived threads", () => {
    expect(siblingThread(scout, 1)).toBe("s2");
    expect(siblingThread({ ...scout, threadId: "s2" }, 1)).toBe("s1");
    expect(siblingThread({ ...scout, threadId: "s2" }, -1)).toBe("s1");
  });
  it("starts from the end when the open thread is not listed, and gives nothing for a lone thread", () => {
    expect(siblingThread({ ...scout, threadId: "gone" }, 1)).toBe("s2");
    expect(siblingThread({ ...scout, threadId: "gone" }, -1)).toBe("s1");
    expect(siblingThread({ id: "a", threadId: "x", tasks: [task("x")] }, 1)).toBeNull();
  });
  it("follows a switch under way", () => {
    expect(siblingThread({ ...scout, switchingTo: "s2" }, 1)).toBe("s1");
  });
});

describe("attentionThread", () => {
  const owners = [scout, writer, room];
  it("goes to the next thread that waits or is unread, across bots and rooms", () => {
    expect(attentionThread(owners, "scout", 1)).toEqual({ botId: "writer", threadId: "w3" });
    expect(attentionThread(owners, "writer", 1)).toEqual({ botId: "room", threadId: "r2" });
    expect(attentionThread(owners, "room", 1)).toEqual({ botId: "writer", threadId: "w3" });
    expect(attentionThread(owners, "scout", -1)).toEqual({ botId: "room", threadId: "r2" });
  });
  it("never picks routine runs or the thread on screen, and gives nothing when nothing waits", () => {
    expect(attentionThread([scout, { ...writer, tasks: [task("w1", { routineRunId: "x", unread: true })] }], "scout", 1)).toBeNull();
    expect(attentionThread([{ ...writer, threadId: "w2" }], "writer", 1)).toEqual({ botId: "writer", threadId: "w3" });
    expect(attentionThread([{ id: "a", threadId: "x", tasks: [task("x", { unread: true })] }], "a", 1)).toBeNull();
  });
});

describe("keepsArrowKeys", () => {
  const el = (init: Record<string, unknown>) => ({ tagName: "DIV", closest: () => null, ...init }) as unknown as EventTarget;
  it("keeps the keys in a field that holds text", () => {
    expect(keepsArrowKeys(el({ tagName: "TEXTAREA", value: "hi" }))).toBe(true);
    expect(keepsArrowKeys(el({ tagName: "INPUT", type: "text", value: "hi" }))).toBe(true);
    expect(keepsArrowKeys(el({ isContentEditable: true, textContent: "hi" }))).toBe(true);
  });
  it("gives the keys up in an empty field and elsewhere", () => {
    expect(keepsArrowKeys(el({ tagName: "TEXTAREA", value: "" }))).toBe(false);
    expect(keepsArrowKeys(el({ isContentEditable: true, textContent: "" }))).toBe(false);
    expect(keepsArrowKeys(el({ tagName: "INPUT", type: "checkbox", value: "on" }))).toBe(false);
    expect(keepsArrowKeys(null)).toBe(false);
  });
  it("keeps the keys inside a dialog and on a section heading", () => {
    expect(keepsArrowKeys(el({ closest: () => ({}) }))).toBe(true);
  });
});

describe("shownOwnerIds", () => {
  it("reads bot and room rows in page order", () => {
    const row = (dataset: Record<string, string>) => ({ dataset });
    const root = { querySelectorAll: () => [row({ sidebarBotRow: "b" }), row({ sidebarGroupRow: "g" }), row({ sidebarBotRow: "b" })] } as unknown as ParentNode;
    expect(shownOwnerIds(root)).toEqual(["b", "g"]);
  });
});

describe("handleThreadKey", () => {
  const state = (selectedId: string) => ({ bots: [scout, writer], groups: [room], selectedId, shortcutsOpen: false }) as unknown as AppState;
  const run = (event: KeyboardEvent, selectedId: string, history = { back: vi.fn(), forward: vi.fn() }) => {
    const dispatch = vi.fn();
    const handled = handleThreadKey(event, { state: state(selectedId), dispatch, showThreads: true, sidebar: null, history });
    return { handled, dispatch, history };
  };

  it("Alt+ArrowDown opens the next thread of the open bot", () => {
    const { handled, dispatch } = run(key("ArrowDown"), "scout");
    expect(handled).toBe(true);
    expect(dispatch).toHaveBeenCalledWith({ type: "switchTask", botId: "scout", threadId: "s2" });
  });
  it("Alt+Shift+ArrowDown opens the next waiting thread of a bot", () => {
    const { handled, dispatch } = run(key("ArrowDown", { shiftKey: true }), "scout");
    expect(handled).toBe(true);
    expect(dispatch).toHaveBeenCalledWith({ type: "switchTask", botId: "writer", threadId: "w3" });
  });
  it("Alt+Shift+ArrowUp opens an unread thread of a room through the room switch", () => {
    const { dispatch } = run(key("ArrowUp", { shiftKey: true }), "scout");
    expect(dispatch).toHaveBeenCalledWith({ type: "select", id: "room", thread: "r2" });
    expect(dispatch).toHaveBeenCalledWith({ type: "switchGroupTask", groupId: "room", threadId: "r2" });
  });
  it("steps the history exactly once and takes the key from the browser", () => {
    const back = run(key("ArrowLeft"), "scout");
    expect(back.handled).toBe(true);
    expect(back.history.back).toHaveBeenCalledTimes(1);
    expect(back.history.forward).not.toHaveBeenCalled();
    const forward = run(key("ArrowRight"), "scout");
    expect(forward.history.forward).toHaveBeenCalledTimes(1);
  });
  it("leaves a key that a section heading already handled", () => {
    const { handled, dispatch } = run(key("ArrowDown", { defaultPrevented: true }), "scout");
    expect(handled).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
    const heading = { tagName: "BUTTON", closest: (selector: string) => (selector.includes("aria-keyshortcuts") ? {} : null) } as unknown as EventTarget;
    expect(run(key("ArrowUp", { target: heading }), "scout").handled).toBe(false);
  });
  it("leaves the arrows to a text field that holds text, history included", () => {
    const field = { tagName: "TEXTAREA", value: "hello", closest: () => null } as unknown as EventTarget;
    for (const name of ["ArrowUp", "ArrowLeft"]) {
      const { handled, dispatch, history } = run(key(name, { target: field }), "scout");
      expect(handled).toBe(false);
      expect(dispatch).not.toHaveBeenCalled();
      expect(history.back).not.toHaveBeenCalled();
    }
  });
  it("does nothing when no bot or room is open", () => {
    expect(run(key("ArrowDown"), "elsewhere").handled).toBe(false);
  });
});

describe("the shortcuts sheet", () => {
  it("lists the thread keys with Option on a Mac and Alt elsewhere", () => {
    const items = SHORTCUT_GROUPS.flatMap((group) => group.items);
    const keys = Object.fromEntries(["thread-sibling", "thread-attention", "thread-history"].map((id) => [id, items.find((item) => item.id === id)]));
    expect(keys["thread-sibling"]).toMatchObject({ macKeys: ["⌥", "↑ / ↓"], winKeys: ["Alt", "↑ / ↓"] });
    expect(keys["thread-attention"]).toMatchObject({ macKeys: ["⌥", "⇧", "↑ / ↓"], winKeys: ["Alt", "Shift", "↑ / ↓"] });
    expect(keys["thread-history"]).toMatchObject({ macKeys: ["⌥", "← / →"], winKeys: ["Alt", "← / →"] });
  });
});

describe("a team's Just me and Team sides", () => {
  afterEach(() => setTeamChats(null));
  const team: TeamChats = { teamId: "team-acme", member: true, opened: [], person: "ada@acme.test" };
  const shared = {
    id: "scout", threadId: "main", yourAccess: "chat", messages: [],
    tasks: [
      task("main", { sharedChat: true, createdAt: 1 }), task("p1", { private: true, createdAt: 2 }), task("p2", { private: true, createdAt: 3 }),
      task("t2", { createdAt: 4, unread: true }), task("p3", { private: true, createdAt: 5, unread: true }),
    ],
  };
  const room = { id: "room", unread: false };
  const row = (id: string) => ({ querySelectorAll: () => [{ dataset: { sidebarBotRow: id } }] }) as unknown as ParentNode;
  const press = (side: TeamSide, name: string, init: Partial<KeyboardEvent>, sidebar: ParentNode | null) => {
    setTeamChats(team);
    const view = teamSideView([shared] as never[], [room] as never[], team, side);
    const dispatch = vi.fn();
    handleThreadKey(key(name, init), { state: { bots: view.bots, groups: view.groups, selectedId: "scout" } as never, dispatch, showThreads: true, sidebar });
    return dispatch.mock.calls.flatMap(([action]) => (action.type === "switchTask" ? [action.threadId] : []));
  };

  it.each([[null], [row("scout")]])("Alt+ArrowDown stays on the side on screen (sidebar rows: %#)", (sidebar) => {
    expect(press("team", "ArrowDown", {}, sidebar)).toEqual(["t2"]);
    expect(press("me", "ArrowDown", {}, sidebar)).toEqual(["p3"]);
    expect(press("me", "ArrowUp", {}, sidebar)).toEqual(["p1"]);
  });

  it.each([[null], [row("scout")]])("Alt+Shift+ArrowDown picks only a thread of the side on screen (sidebar rows: %#)", (sidebar) => {
    expect(press("team", "ArrowDown", { shiftKey: true }, sidebar)).toEqual(["t2"]);
    expect(press("me", "ArrowDown", { shiftKey: true }, sidebar)).toEqual(["p3"]);
  });
});
