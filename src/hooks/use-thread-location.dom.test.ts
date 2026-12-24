// @vitest-environment happy-dom
import { act, createElement, useReducer } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initialState, openBot, openBotThread, openThread, reducer, type Action, type AppState, type Bot, type Group } from "@/state/store";
import { openChatLink } from "@/components/ThreadRefs";
import { SidebarThreadHistory } from "@/components/SidebarThreadHistory";
import { botForSide } from "@/state/team-side";
import { panelStatusCounts, panelThreads } from "@/lib/panel-threads";
import { useThreadLocation } from "./use-thread-location";

const scout: Bot = {
  id: "scout", threadId: "scout-main", mainThreadId: "scout-main", name: "Scout", title: "", description: "",
  notifications: true, color: "green", unread: false, messages: [], modelSelection: { instanceId: "fake", model: "test" },
  tasks: [{ threadId: "scout-main", title: "Main", createdAt: 1 }, { threadId: "scout-work", title: "Report", createdAt: 2 }],
};
const writer: Bot = { ...scout, id: "writer", name: "Writer", threadId: "writer-main", mainThreadId: "writer-main", tasks: [] };
const room: Group = {
  id: "room", threadId: "room-main", name: "Delivery", memberIds: [], defaultResponder: { kind: "mentions" },
  bulletin: "", unread: false, createdAt: 1, messages: [],
  tasks: [{ threadId: "room-work", title: "Launch", createdAt: 2 }],
};
const ready: AppState = { ...initialState, hydrated: true, bots: [scout, writer], groups: [room], selectedId: scout.id };
const query = () => new URLSearchParams(location.search);
let root: Root | undefined;
let host: HTMLDivElement;
let dispatch: (action: Action) => void;
let current: AppState;
let controls: ReturnType<typeof useThreadLocation>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  history.replaceState(null, "", "/chat?lang=en#top");
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mount(threadsShown: boolean, start = ready, narrow = false, lists?: Pick<AppState, "bots" | "groups">) {
  function Chat() {
    const [state, update] = useReducer(reducer, start);
    dispatch = update;
    current = state;
    controls = useThreadLocation(state, update, threadsShown, narrow, lists);
    return createElement(SidebarThreadHistory, { controls, compact: false });
  }
  host = document.createElement("div");
  root = createRoot(host);
  await act(async () => root?.render(createElement(Chat)));
}

const settleBot = (bot: Bot, threadId: string) => act(async () => dispatch({ type: "taskSwitched", bot: { ...bot, threadId } }));

async function traverse(direction: "back" | "forward") {
  await act(async () => {
    const event = new Promise<void>((resolve) => window.addEventListener("popstate", () => resolve(), { once: true }));
    history[direction]();
    await event;
  });
}

it("stays on the Board of a phone in Panel when Back leaves a sheet's entry", async () => {
  await mount(true, ready, true);
  await act(async () => { dispatch({ type: "showBoard" }); controls.openChat(); });
  const pane = controls.pane;
  history.pushState({ ...history.state, seiraSheet: true }, "");
  await traverse("back");
  expect(current.activeView).toBe("board");
  expect(controls.pane).toBe(pane);
});

describe.each([["Simple", false], ["Advanced", true]] as const)("%s thread address", (_mode, shown) => {
  it("stays on the page that is open when Back leaves a sheet's entry, also after a start without an address", async () => {
    await mount(shown);
    await act(async () => dispatch({ type: "showBoard" }));
    history.pushState({ ...history.state, seiraSheet: true }, "");
    await traverse("back");
    expect(current.activeView).toBe("board");
  });

  it("writes both IDs, preserves other URL fields, and pushes once per switch", async () => {
    const push = vi.spyOn(history, "pushState");
    await mount(shown);
    expect(query().get("bot")).toBe("scout");
    expect(query().get("thread")).toBe("scout-main");
    expect(location.pathname + location.hash).toBe("/chat#top");
    expect(query().get("lang")).toBe("en");
    expect(push).not.toHaveBeenCalled();

    await act(async () => openBotThread(dispatch, scout, "scout-work", shown));
    expect(query().get("thread")).toBe("scout-main");
    await settleBot(scout, "scout-work");
    expect(query().get("thread")).toBe("scout-work");
    expect(push).toHaveBeenCalledTimes(1);

    await act(async () => openBotThread(dispatch, current.bots[0], "scout-work", shown));
    await settleBot(scout, "scout-work");
    expect(push).toHaveBeenCalledTimes(1);

    await act(async () => openBot(dispatch, writer, shown));
    expect(query().get("bot")).toBe("writer");
    expect(query().get("thread")).toBe("writer-main");
    expect(push).toHaveBeenCalledTimes(2);
  });

  it("restores Back and Forward without adding a history entry", async () => {
    await mount(shown);
    await act(async () => openBotThread(dispatch, scout, "scout-work", shown));
    await settleBot(scout, "scout-work");
    await act(async () => openBot(dispatch, writer, shown));
    const push = vi.spyOn(history, "pushState");

    await traverse("back");
    expect(current.selectedId).toBe("scout");
    await traverse("back");
    expect(current.bots[0].switchingTo).toBe("scout-main");
    await settleBot(scout, "scout-main");
    expect(current.bots[0].threadId).toBe("scout-main");
    await traverse("forward");
    expect(current.bots[0].switchingTo).toBe("scout-work");
    await settleBot(scout, "scout-work");
    await traverse("forward");
    expect(current.selectedId).toBe("writer");
    expect(query().get("thread")).toBe("writer-main");
    expect(push).not.toHaveBeenCalled();
  });

  it("restores the URL on reload even when the server selected a different thread", async () => {
    await mount(shown);
    await act(async () => openBotThread(dispatch, scout, "scout-work", shown));
    await settleBot(scout, "scout-work");
    await act(async () => root?.unmount());
    const push = vi.spyOn(history, "pushState");

    await mount(shown);
    expect(current.bots[0].switchingTo).toBe("scout-work");
    expect(query().get("thread")).toBe("scout-work");
    await settleBot(scout, "scout-work");
    expect(current.bots[0].threadId).toBe("scout-work");
    expect(push).not.toHaveBeenCalled();
  });

  it("waits for hydration and keeps a legacy thread-first link", async () => {
    history.replaceState(null, "", "/chat?thread=scout-work&bot=scout");
    await mount(shown, initialState);
    expect(query().get("thread")).toBe("scout-work");

    await act(async () => dispatch({ type: "hydrate", bots: ready.bots, groups: ready.groups, computerControl: {} }));
    expect(current.bots[0].switchingTo).toBe("scout-work");
    await settleBot(scout, "scout-work");
    expect(location.search).toBe("?thread=scout-work&bot=scout");
  });
});

it("keeps a room's destination in the URL while the transcript is loading", async () => {
  history.replaceState(null, "", "/?bot=room&thread=room-work");
  const push = vi.spyOn(history, "pushState");
  await mount(false);
  expect(current.selectedId).toBe("room");
  expect(current.groups[0].switchingTo).toBe("room-work");
  expect(query().get("thread")).toBe("room-work");

  await act(async () => {
    dispatch({ type: "groupPatched", group: { id: room.id, threadId: "room-work", messages: [] } });
    dispatch({ type: "groupNavigationSettled", groupId: room.id });
  });
  expect(query().get("thread")).toBe("room-work");
  expect(push).not.toHaveBeenCalled();
});

it("reports a missing thread and replaces its address with the current chat", async () => {
  history.replaceState(null, "", "/?thread=elsewhere");
  await mount(false);
  expect(current.notice).toEqual({ kind: "thread-gone", botName: null });
  expect(query().get("thread")).toBe("scout-main");
});

it("enables only adjacent app history entries and drops forward entries after a new visit", async () => {
  await mount(true);
  expect(controls.canGoBack).toBe(false);
  expect(controls.canGoForward).toBe(false);
  await act(async () => openBot(dispatch, writer, true));
  expect(controls.canGoBack).toBe(true);
  expect(controls.canGoForward).toBe(false);
  await traverse("back");
  await settleBot(scout, "scout-main");
  expect(controls.canGoBack).toBe(false);
  expect(controls.canGoForward).toBe(true);
  await act(async () => openBotThread(dispatch, scout, "scout-work", true));
  await settleBot(scout, "scout-work");
  expect(controls.canGoBack).toBe(true);
  expect(controls.canGoForward).toBe(false);
});

it("uses the visible buttons to revisit a room and a bot, including after reload", async () => {
  const button = (name: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;
  const visit = async (name: string) => {
    await act(async () => {
      const event = new Promise<void>((resolve) => window.addEventListener("popstate", () => resolve(), { once: true }));
      button(name).click();
      await event;
    });
  };
  await mount(true);
  expect(button("Back").disabled).toBe(true);
  expect(button("Forward").disabled).toBe(true);
  await act(async () => dispatch({ type: "select", id: room.id }));
  expect(button("Back").disabled).toBe(false);
  await visit("Back");
  await settleBot(scout, "scout-main");
  expect(current.selectedId).toBe(scout.id);
  expect(button("Back").disabled).toBe(true);
  expect(button("Forward").disabled).toBe(false);
  await act(async () => root?.unmount());
  await mount(true);
  await settleBot(scout, "scout-main");
  expect(button("Forward").disabled).toBe(false);
  await visit("Forward");
  expect(current.selectedId).toBe(room.id);
  expect(button("Forward").disabled).toBe(true);
});

describe("Narrow Panel history", () => {
  it.each(["me", "team"] as const)("shows only the %s titles and counts after Back", async (side) => {
    const bot: Bot = { ...scout, yourAccess: "chat", tasks: [
      { threadId: "scout-main", title: "Shared report", createdAt: 1, sharedChat: true, busy: true },
      { threadId: "notes", title: "Private notes", createdAt: 2, private: true, activity: "waiting-on-you" },
    ] };
    const bots = [writer, botForSide(bot, side)];
    await mount(true, { ...ready, bots: [bot, writer] }, true, { bots, groups: [] });
    await act(async () => controls.openChat());
    await traverse("back");
    expect(controls.pane).toBe("threads");
    const owner = controls.threadOwner;
    if (!owner) throw new Error("Missing thread list");
    expect(panelThreads(owner, { bots }).map((row) => row.title)).toEqual([side === "me" ? "Private notes" : "Shared report"]);
    expect(panelStatusCounts(owner, bots)).toEqual({ running: Number(side === "team"), waiting: Number(side === "me"), failed: 0 });
  });

  it("returns to the owner list when the selected room is absent on this side", async () => {
    await mount(true, { ...ready, selectedId: room.id }, true, { bots: [scout], groups: [] });
    await act(async () => controls.openChat());
    await traverse("back");
    expect(controls.pane).toBe("owners");
    expect(controls.threadOwner).toBeUndefined();
  });

  it("puts the owner and thread lists behind a chat and restores them after reload", async () => {
    await mount(true, ready, true);
    expect(controls.pane).toBe("owners");
    await act(async () => controls.openChat());
    expect(controls.pane).toBe("chat");
    await traverse("back");
    expect(controls.pane).toBe("threads");
    await act(async () => root?.unmount());
    await mount(true, ready, true);
    expect(controls.pane).toBe("threads");
    await traverse("back");
    expect(controls.pane).toBe("owners");
    await traverse("forward");
    expect(controls.pane).toBe("threads");
    await traverse("forward");
    expect(controls.pane).toBe("chat");
  });

  it.each(["notification", "link"])("opens the current chat from either list on a %s", async (source) => {
    await mount(true, ready, true);
    // The act() result is not a real promise: await each call instead of chaining .then().
    const open = async () => {
      await act(async () => {
        if (source === "notification") openThread(dispatch, { botId: scout.id, threadId: scout.threadId }, current, true);
        else openChatLink(dispatch, "seira://thread/scout-main?bot=scout", current, true);
      });
      await settleBot(scout, "scout-main");
    };
    expect(controls.pane).toBe("owners");
    await open();
    expect(controls.pane).toBe("chat");
    await traverse("back");
    await settleBot(scout, "scout-main");
    expect(controls.pane).toBe("threads");
    await open();
    expect(controls.pane).toBe("chat");
    expect(query().get("thread")).toBe("scout-main");
    await traverse("back");
    expect(controls.pane).toBe("threads");
    await traverse("back");
    expect(controls.pane).toBe("owners");
  });

  it("opens the chosen bot and returns to its own list", async () => {
    await mount(true, ready, true);
    await act(async () => openBot(dispatch, writer, true));
    expect(controls.pane).toBe("chat");
    expect(query().get("thread")).toBe("writer-main");
    await traverse("back");
    expect(controls.pane).toBe("threads");
    expect(current.selectedId).toBe("writer");
  });

  it("opens a room link with its thread list one step back", async () => {
    history.replaceState(null, "", "/chat?bot=room&thread=room-main");
    await mount(true, ready, true);
    expect(current.selectedId).toBe("room");
    expect(controls.pane).toBe("chat");
    await traverse("back");
    expect(controls.pane).toBe("threads");
    expect(query().get("bot")).toBe("room");
  });
});
