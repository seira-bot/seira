// @vitest-environment happy-dom
import { act, createElement, Fragment, useReducer, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useThreadLocation } from "@/hooks/use-thread-location";
import { initialState, openBot, reducer, type Action, type AppState, type Bot } from "@/state/store";
import { useSheetHistory } from "./phone-sheet";

const bot = (id: string): Bot => ({
  id, threadId: `${id}-main`, mainThreadId: `${id}-main`, name: id, title: "", description: "", notifications: true, color: "green", unread: false,
  messages: [], modelSelection: { instanceId: "fake", model: "test" }, tasks: [],
});
const ready: AppState = { ...initialState, hydrated: true, bots: [bot("scout"), bot("writer"), bot("third")], groups: [], selectedId: "scout" };

let root: Root;
let dispatch: (action: Action) => void;
let current: AppState;
let openChat: () => void;
let setGoal: (open: boolean) => void;
let setPart: (open: boolean) => void;
let shown: string;
let narrow: boolean;

function Entry({ level, onBack }: { level: number; onBack: () => void }) {
  useSheetHistory(onBack, level);
  return null;
}
function Board() {
  const [goal, goalOpen] = useState(false);
  const [part, partOpen] = useState(false);
  setGoal = goalOpen;
  setPart = partOpen;
  shown = goal ? (part ? "part" : "goal") : "list";
  return createElement(Fragment, null,
    goal && createElement(Entry, { level: 1, onBack: () => goalOpen(false) }),
    goal && part && createElement(Entry, { level: 2, onBack: () => partOpen(false) }));
}
function App() {
  const [state, update] = useReducer(reducer, ready);
  dispatch = update;
  current = state;
  openChat = useThreadLocation(state, update, false, narrow).openChat;
  return state.activeView === "board" ? createElement(Board) : null;
}

const settle = () => act(async () => {
  for (const one of current.bots) if (one.switchingTo) dispatch({ type: "taskSwitched", bot: { ...one, threadId: one.switchingTo, switchingTo: undefined } });
});
const drain = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
const go = async (steps: number) => { await act(async () => { history.go(steps); }); await drain(); await settle(); };
const start = async () => {
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(App)));
  await settle();
};
const showBoard = () => act(async () => dispatch({ type: "showBoard" }));
const goal = async (open: boolean) => { await act(async () => setGoal(open)); await drain(); };
const part = async (open: boolean) => { await act(async () => setPart(open)); await drain(); };
const chatWith = async (at: number) => { await act(async () => openBot(dispatch, current.bots[at]!, false)); await drain(); await settle(); };
/** The app starts again on the entries that the last one left, without its clean-up. */
const reload = async () => {
  const kept = { ...history.state }, url = location.href;
  const steps = vi.spyOn(history, "go").mockImplementation(() => undefined);
  await act(async () => root.unmount());
  await drain();
  steps.mockRestore();
  history.replaceState(kept, "", url);
  await start();
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  history.replaceState(null, "", "/chat");
  narrow = false;
});
afterEach(async () => {
  await act(async () => root.unmount());
  await drain();
  vi.unstubAllGlobals();
});

describe.each([["Simple", false], ["Panel on a phone", true]] as const)("a goal opened after an entry was left behind (%s)", (_name, phone) => {
  beforeEach(async () => {
    narrow = phone;
    await start();
    if (phone) await act(async () => openChat());
    await showBoard();
    await goal(true);
  });
  const closesOntoTheBoard = async () => {
    await chatWith(2);
    expect(history.state.seiraSheet).toBeUndefined();
    await showBoard();
    await goal(true);
    expect(history.state).toMatchObject({ seiraSheet: true, seiraSheetDepth: 1 });
    await goal(false);
    await settle();
    expect(current).toMatchObject({ activeView: "board", selectedId: "third" });
    expect(shown).toBe("list");
  };

  it("stays on the Board after a reload with a goal open and a chat with another bot", async () => {
    await reload();
    await closesOntoTheBoard();
  });

  it("stays on the Board after a chat was opened from a part and Back left it", async () => {
    await part(true);
    await act(async () => openBot(dispatch, current.bots[1]!, false));
    await drain();
    await go(phone ? -3 : -1);
    await closesOntoTheBoard();
  });
});

describe("a goal opened on the entry of a part that is gone", () => {
  beforeEach(async () => {
    await start();
    await showBoard();
    await goal(true);
    await part(true);
  });
  const oneBackCloses = async () => {
    await goal(true);
    expect(history.state).toMatchObject({ seiraSheet: true, seiraSheetDepth: 1 });
    expect(shown).toBe("goal");
    await go(-1);
    expect(shown).toBe("list");
    expect(current.activeView).toBe("board");
  };

  it("closes with one Back after Back twice and Forward twice", async () => {
    await go(-1);
    await go(-1);
    await go(1);
    await go(1);
    expect(history.state.seiraSheetDepth).toBe(2);
    await oneBackCloses();
  });

  it("closes with one Back after a reload", async () => {
    await reload();
    await showBoard();
    await oneBackCloses();
  });
});
