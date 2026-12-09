// @vitest-environment happy-dom
import { act, createElement, useReducer } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initialState, openBot, openBotThread, reducer, type Action, type AppState, type Bot, type Group } from "@/state/store";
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
let dispatch: (action: Action) => void;
let current: AppState;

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

async function mount(threadsShown: boolean, start = ready) {
  function Chat() {
    const [state, update] = useReducer(reducer, start);
    dispatch = update;
    current = state;
    useThreadLocation(state, update, threadsShown);
    return null;
  }
  root = createRoot(document.createElement("div"));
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

describe.each([["Simple", false], ["Advanced", true]] as const)("%s thread address", (_mode, shown) => {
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
