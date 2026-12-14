import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lastThreadOf, LAST_THREAD_KEY, rememberLastThread } from "@/lib/last-thread";
import { setTeamChats } from "./team-chats";
import { botMarks, chatOnScreen, markedThread, openBotRow, openRoomRow, openRoomThread, shownBotThread } from "./thread-navigation";
import { attentionJumpActions } from "@/components/SidebarBotActivity";

type Task = { threadId: string; activity?: string; unread?: boolean; busy?: boolean; routineRunId?: string; closedBy?: unknown; openedBy?: { burstId?: string }; archivedAt?: number; createdAt?: number; updatedAt?: number };
const chief = (tasks: Task[], threadId = "main", mainThreadId = "main") => ({ id: "cos", threadId, mainThreadId, tasks: [{ threadId: "main", createdAt: 1 }, ...tasks] });
const opened = (bot: ReturnType<typeof chief>, threadsShown: boolean) => {
  const dispatch = vi.fn();
  openBotRow(dispatch, bot, threadsShown);
  return dispatch.mock.calls.map(([action]) => action);
};

const memory = new Map<string, string>();
beforeEach(() => {
  memory.clear();
  vi.stubGlobal("localStorage", { getItem: (key: string) => memory.get(key) ?? null, setItem: (key: string, value: string) => void memory.set(key, value) });
});
afterEach(() => { setTeamChats(null); vi.unstubAllGlobals(); });

describe("what a bot's row or tile is marked for", () => {
  it("is what waits on the person first, then an unread reply, then work under way", () => {
    const working = { threadId: "work", busy: true }, unread = { threadId: "reply", unread: true }, waiting = { threadId: "ask", activity: "waiting-on-you" };
    expect(markedThread(chief([working]), false)).toBe("work");
    expect(markedThread(chief([working, unread]), false)).toBe("reply");
    expect(markedThread(chief([working, unread, waiting]), false)).toBe("ask");
  });

  it("is the newest of equals, unless the thread the bot opens to is one of them", () => {
    const older = { threadId: "older", unread: true, updatedAt: 5 }, newer = { threadId: "newer", unread: true, updatedAt: 9 };
    expect(markedThread(chief([older, newer]), false)).toBe("newer");
    expect(markedThread({ ...chief([older, newer]), tasks: [{ threadId: "main", unread: true, createdAt: 1 }, older, newer] }, false)).toBe("main");
  });

  it("is never a routine's run, nor an archived thread unless it waits on the person, as the row's own dot reads them", () => {
    expect(markedThread(chief([{ threadId: "run", busy: true, routineRunId: "r" }]), false)).toBeNull();
    expect(markedThread(chief([{ threadId: "put-away", unread: true, archivedAt: 1 }]), false)).toBeNull();
    expect(markedThread(chief([{ threadId: "put-away", activity: "waiting-on-you", archivedAt: 0 }]), false)).toBe("put-away");
  });

  it("is nothing on a quiet bot", () => {
    expect(markedThread(chief([{ threadId: "quiet" }]), false)).toBeNull();
    expect(markedThread({ id: "x", threadId: "t" } as unknown as ReturnType<typeof chief>, false)).toBeNull();
  });
});

describe("what a bot's badge counts", () => {
  const waiting = { threadId: "ask", activity: "waiting-on-you" }, unread = { threadId: "reply", unread: true }, working = { threadId: "work", busy: true };

  it("counts every thread that waits, holds an unread reply or works, apart from the one on screen", () => {
    const bot = chief([waiting, unread, working]);
    expect(botMarks(bot)).toEqual({ count: 3, thread: "ask", waiting: true });
    expect(botMarks(bot, "ask")).toEqual({ count: 2, thread: "reply", waiting: false });
    expect(botMarks(chief([unread]), "reply")).toEqual({ count: 0, thread: null, waiting: false });
  });

  it("is the same count in either mode, and never counts a routine's run", () => {
    expect(botMarks(chief([{ threadId: "run", busy: true, routineRunId: "r" }])).count).toBe(0);
    expect(botMarks(chief([unread])).count).toBe(1);
  });

  it("skips the thread on screen when it picks the thread a click on the badge opens", () => {
    expect(markedThread(chief([waiting, unread]), false, "ask")).toBe("reply");
  });

  it("names the thread on screen only for the bot on screen", () => {
    expect(shownBotThread({ threadId: "now", switchingTo: "next" }, true)).toBe("next");
    expect(shownBotThread({ threadId: "now" }, true)).toBe("now");
    expect(shownBotThread({ threadId: "now" }, false)).toBeUndefined();
  });
});

describe("the chat on screen", () => {
  const state = { activeView: "chat", selectedId: "cos", bots: [{ id: "cos", threadId: "t1" }], groups: [{ id: "room", threadId: "r1", switchingTo: "r2", tasks: [] }] } as unknown as Parameters<typeof chatOnScreen>[0];

  it("is the selected bot's thread, or the one a room is switching to", () => {
    expect(chatOnScreen(state)).toEqual({ ownerId: "cos", threadId: "t1" });
    expect(chatOnScreen({ ...state, selectedId: "room" })).toEqual({ ownerId: "room", threadId: "r2" });
  });

  it("is nothing off the chat view or for an unknown chat", () => {
    expect(chatOnScreen({ ...state, activeView: "files" } as typeof state)).toBeNull();
    expect(chatOnScreen({ ...state, selectedId: "gone" })).toBeNull();
  });
});

describe("a click on a bot's row or tile", () => {
  const work = { threadId: "work", unread: true };
  const tasks = [work, { threadId: "side", createdAt: 5 }];

  it("opens the thread the person last had open with the bot, by the switch alone while threads are hidden", () => {
    rememberLastThread("cos", "side");
    expect(opened(chief(tasks), false)).toEqual([{ type: "switchTask", botId: "cos", threadId: "side" }]);
  });

  it("switches alone while threads are shown too, so the thread left behind stays unread", () => {
    rememberLastThread("cos", "side");
    expect(opened(chief(tasks), true)).toEqual([{ type: "switchTask", botId: "cos", threadId: "side" }]);
  });

  it("selects the bot when the thread to return to is the one it is on already", () => {
    rememberLastThread("cos", "side");
    expect(opened(chief(tasks, "side"), false)).toEqual([{ type: "select", id: "cos" }]);
    expect(opened(chief(tasks, "side"), true)).toEqual([{ type: "select", id: "cos" }]);
  });

  it("never lets a mark change where a click lands", () => {
    rememberLastThread("cos", "side");
    const waiting = [{ threadId: "ask", activity: "waiting-on-you" }, ...tasks];
    expect(opened(chief(waiting), false)).toEqual([{ type: "switchTask", botId: "cos", threadId: "side" }]);
    expect(opened(chief(waiting, "side"), false)).toEqual([{ type: "select", id: "cos" }]);
  });

  it("opens the main thread while threads are hidden, and the current thread while they are shown, when none is remembered", () => {
    expect(opened(chief(tasks), false)).toEqual([{ type: "select", id: "cos" }]);
    expect(opened(chief(tasks, "work"), true)).toEqual([{ type: "select", id: "cos" }]);
    expect(opened(chief(tasks, "work"), false)).toEqual([{ type: "switchTask", botId: "cos", threadId: "main" }]);
  });

  it("falls back the same way when the remembered thread is gone, archived, closed by a bot, a burst thread or a routine's run", () => {
    for (const gone of [{ threadId: "side", archivedAt: 1 }, { threadId: "side", routineRunId: "r" }, { threadId: "side", closedBy: { botId: "x" } }, { threadId: "side", openedBy: { burstId: "b" } }]) {
      rememberLastThread("cos", "side");
      expect(opened(chief([work, gone]), false)).toEqual([{ type: "select", id: "cos" }]);
    }
    rememberLastThread("cos", "deleted");
    expect(opened(chief(tasks), false)).toEqual([{ type: "select", id: "cos" }]);
    expect(opened(chief(tasks, "work"), true)).toEqual([{ type: "select", id: "cos" }]);
  });

  it("remembers per bot", () => {
    rememberLastThread("other", "side");
    expect(lastThreadOf("cos")).toBeUndefined();
    expect(opened(chief(tasks), false)).toEqual([{ type: "select", id: "cos" }]);
    expect(memory.has(LAST_THREAD_KEY)).toBe(true);
  });

  it("leaves a team's Cloud alone: there a bot's row is the person's own conversation", () => {
    setTeamChats({ teamId: "acme", member: true, opened: [] });
    rememberLastThread("cos", "side");
    const bot = { ...chief([work]), tasks: [{ threadId: "mine", private: true, createdAt: 3 }, work, { threadId: "side" }] };
    expect(opened(bot as ReturnType<typeof chief>, false)).toEqual([{ type: "switchTask", botId: "cos", threadId: "mine" }]);
  });
});

describe("a hand-off's chip for work in a room", () => {
  const room = { id: "room", threadId: "room-now", tasks: [{ threadId: "room-now" }, { threadId: "room-older" }] };
  const clicked = (comm: { groupId: string; threadId?: string }) => {
    const dispatch = vi.fn();
    openRoomThread(dispatch, comm, [room]);
    return dispatch.mock.calls.map(([action]) => action);
  };

  it("lands on the thread it names, not whichever the room is on", () => {
    expect(clicked({ groupId: "room", threadId: "room-older" })).toEqual([{ type: "select", id: "room", thread: "room-older" }, { type: "switchGroupTask", groupId: "room", threadId: "room-older" }]);
  });

  it("opens the room when it names no thread, or one the room no longer has", () => {
    expect(clicked({ groupId: "room" })).toEqual([{ type: "select", id: "room" }]);
    expect(clicked({ groupId: "room", threadId: "deleted" })).toEqual([{ type: "select", id: "room" }]);
  });
});

describe("opening a room thread while the room is switching to another thread", () => {
  const switching = { id: "war", threadId: "r1", switchingTo: "r2", tasks: [{ threadId: "r1", createdAt: 1 }, { threadId: "r2", createdAt: 2 }] };

  it("keeps the remembered thread named from the room's row, so the switch under way cannot open and read the other", () => {
    rememberLastThread("war", "r1");
    const dispatch = vi.fn();
    openRoomRow(dispatch, switching);
    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([
      { type: "select", id: "war", thread: "r1" },
      { type: "switchGroupTask", groupId: "war", threadId: "r1" },
    ]);
  });

  it("switches back to the thread picked in Active Threads or pinned threads", () => {
    const entry = { kind: "group" as const, groupId: "war", groupName: "war", groupThreadId: "r1", groupSwitchingTo: "r2", task: { threadId: "r1", title: "r1", createdAt: 1, queued: false } };
    expect(attentionJumpActions(entry)).toEqual([
      { type: "select", id: "war", thread: "r1" },
      { type: "switchGroupTask", groupId: "war", threadId: "r1" },
    ]);
  });
});
