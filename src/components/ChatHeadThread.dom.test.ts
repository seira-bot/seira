// @vitest-environment happy-dom
// The chat header's two buttons in a real DOM: the bot's name opens its profile, the thread's title opens the switcher.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { t } from "@/lib/i18n";
import { initialState, StoreContext, type AppState, type Bot } from "@/state/store";
import { setTeamChats } from "@/state/team-chats";
import { ChatHeadPill } from "./ChatHeadPill";

const dispatch = vi.fn();
const bot: Bot = {
  id: "scout", threadId: "main", mainThreadId: "main", name: "Scout", title: "", description: "", notifications: true, color: "green", unread: false,
  modelSelection: { instanceId: "claude", model: "test" }, messages: [],
  tasks: [
    { threadId: "main", title: "Plan the launch", createdAt: 1 },
    { threadId: "old", title: "Older notes", createdAt: 2 },
    { threadId: "reply", title: "Finished reply", createdAt: 3, unread: true },
    { threadId: "ask", title: "Approval needed", createdAt: 4, activity: "waiting-on-you" },
    { threadId: "routine", title: "Morning digest", createdAt: 5, routineRunId: "run" },
  ],
} as Bot;

let host: HTMLDivElement;
let root: Root;
const onToggle = vi.fn();
const render = (of: Bot = bot, extra: Partial<Parameters<typeof ChatHeadPill>[0]> = {}, team = false) => flushSync(() => root.render(createElement(StoreContext.Provider,
  { value: { state: { ...initialState, bots: [of], ...(team ? { config: { ...initialState.config, team: { id: "acme", name: "Acme" } } } : {}) } as AppState, dispatch, flushBotPatches: vi.fn(), refreshInstances: vi.fn(), refreshModels: vi.fn() } as never },
  createElement(ChatHeadPill, { bot: of, avatar: { state: "idle", motion: "none", motionKey: 0, animated: false } as never, privacy: null, onToggle, ...extra }))));
const click = (element: Element | null) => flushSync(() => (element as HTMLElement).click());
const chip = () => host.querySelector<HTMLButtonElement>("[data-thread-chip]")!;
const search = () => host.querySelector(`input[aria-label="${t("task.search")}"]`);

beforeEach(() => {
  document.documentElement.dataset.reducedMotion = "true";
  dispatch.mockClear();
  onToggle.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  setTeamChats(null);
  flushSync(() => root.unmount());
  host.remove();
  delete document.documentElement.dataset.reducedMotion;
});

describe("the bot name and the thread title", () => {
  it("shows the open thread's title on the bot's main thread, with the full title on hover", () => {
    render();
    expect(chip().textContent).toContain("Plan the launch");
    expect(chip().getAttribute("title")).toBe("Plan the launch");
    expect(chip().querySelector("span")!.className).toContain("truncate");
  });

  it("calls an untitled thread New thread", () => {
    render({ ...bot, tasks: [{ threadId: "main", title: "New thread", createdAt: 1 }, ...bot.tasks!.slice(1)] } as Bot);
    expect(chip().textContent).toContain("New thread");
  });

  it("opens the profile from the name and leaves the switcher closed", () => {
    render();
    click(host.querySelector("[data-chathead-pill]"));
    expect(onToggle).toHaveBeenCalledOnce();
    expect(search()).toBeNull();
  });

  it("opens the switcher from the title: newest first, with marks, a filter box and New thread", () => {
    render();
    click(chip());
    expect(onToggle).not.toHaveBeenCalled();
    expect(search()).not.toBeNull();
    const rows = [...host.querySelectorAll("[role=group] button.min-w-0")].map((row) => row.textContent ?? "");
    expect(rows).toHaveLength(4);
    expect(rows[0]).toContain("Approval needed");
    expect(rows[0]).toContain(t("task.waiting"));
    expect(rows.map((row) => ["Approval needed", "Finished reply", "Older notes", "Plan the launch"].find((title) => row.includes(title)))).toEqual(["Approval needed", "Finished reply", "Older notes", "Plan the launch"]);
    expect(rows.find((row) => row.includes("Finished reply"))).toContain(t("task.unread"));
    expect(rows.join("")).not.toContain("Morning digest");
    expect(host.querySelector(`button[aria-label="${t("task.newShort")}"]`)).not.toBeNull();
  });

  it("switches to the picked thread in the same bot", () => {
    render();
    click(chip());
    click([...host.querySelectorAll("[role=group] button.min-w-0")].find((row) => row.textContent?.includes("Older notes")) ?? null);
    expect(dispatch).toHaveBeenCalledWith({ type: "switchTask", botId: "scout", threadId: "old" });
  });
});

describe("the count of other threads that need a look", () => {
  it("is visible beside the title and opens the switcher narrowed to those threads", () => {
    render();
    const more = host.querySelector<HTMLButtonElement>("[data-thread-more]")!;
    expect(more.textContent).toBe(t("task.moreCount", { count: 2 }));
    click(more);
    expect(search()).not.toBeNull();
    expect(host.querySelector("[data-thread-narrowed]")).not.toBeNull();
    const rows = [...host.querySelectorAll("[role=group] button.min-w-0")].map((row) => row.textContent ?? "");
    expect(rows).toHaveLength(2);
    expect(rows.join("")).toContain("Approval needed");
    expect(rows.join("")).toContain("Finished reply");
    expect(rows.join("")).not.toContain("Older notes");
    click([...host.querySelectorAll("[data-thread-narrowed] button")].at(-1) ?? null);
    expect(host.querySelectorAll("[role=group] button.min-w-0")).toHaveLength(4);
  });

  it("shows the whole list from the title, even when the count is shown", () => {
    render();
    click(chip());
    expect(host.querySelector("[data-thread-narrowed]")).toBeNull();
  });

  it("is absent when no other thread needs a look", () => {
    render({ ...bot, tasks: bot.tasks!.map((task) => ({ ...task, unread: false, activity: undefined })) } as Bot);
    expect(host.querySelector("[data-thread-more]")).toBeNull();
  });
});

describe("renaming the open thread from the header menu", () => {
  const field = () => host.querySelector<HTMLInputElement>("input[data-thread-rename]");
  const type = (value: string) => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    flushSync(() => { set.call(field()!, value); field()!.dispatchEvent(new Event("input", { bubbles: true })); });
  };
  const press = (key: string) => flushSync(() => { field()!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });

  it("turns the title into a field and renames that thread, never the bot", () => {
    const onDone = vi.fn();
    render(bot, { renameThread: { active: true, onDone } });
    expect(field()!.value).toBe("Plan the launch");
    type("Launch week");
    press("Enter");
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({ type: "renameTask", botId: "scout", threadId: "main", title: "Launch week" });
    expect(onDone).toHaveBeenCalledOnce();
    expect(dispatch.mock.calls.some(([action]) => action.type === "updateBot" || action.type === "patchBot")).toBe(false);
  });

  it("keeps the title on Escape", () => {
    const onDone = vi.fn();
    render(bot, { renameThread: { active: true, onDone } });
    type("Something else");
    press("Escape");
    expect(dispatch).not.toHaveBeenCalled();
    expect(onDone).toHaveBeenCalledOnce();
  });
});

describe("on a team's Cloud", () => {
  const shared: Bot = {
    ...bot, yourAccess: "chat", threadId: "team-main", mainThreadId: "team-main",
    tasks: [
      { threadId: "team-main", title: "Team chat", createdAt: 1, sharedChat: true },
      { threadId: "team-extra", title: "Team planning", createdAt: 2, sharedChat: true, unread: true },
      { threadId: "mine-a", title: "My notes", createdAt: 3, private: true },
      { threadId: "mine-b", title: "My draft", createdAt: 4, private: true, activity: "waiting-on-you" },
    ],
  } as Bot;
  const titles = () => [...host.querySelectorAll("[role=group] button.min-w-0")].map((row) => row.textContent ?? "");

  beforeEach(() => setTeamChats({ teamId: "acme", member: true, opened: [], person: "ada@acme.test" }));

  it("lists only the shared threads from a shared thread, and counts only those", () => {
    render(shared, {}, true);
    expect(host.querySelector("[data-thread-more]")!.textContent).toBe(t("task.moreCount", { count: 1 }));
    click(chip());
    expect(titles()).toHaveLength(2);
    expect(titles().join("")).toContain("Team planning");
    expect(titles().join("")).not.toContain("My notes");
    expect(titles().join("")).not.toContain("My draft");
  });

  it("lists only the person's own threads from a private thread, and counts only those", () => {
    render({ ...shared, threadId: "mine-a" } as Bot, {}, true);
    expect(host.querySelector("[data-thread-more]")!.textContent).toBe(t("task.moreCount", { count: 1 }));
    click(chip());
    expect(titles()).toHaveLength(2);
    expect(titles().join("")).toContain("My draft");
    expect(titles().join("")).not.toContain("Team");
  });
});

describe("the switcher scope", () => {
  const other: Bot = {
    id: "atlas", threadId: "atlas-main", mainThreadId: "atlas-main", name: "Atlas", title: "", description: "", notifications: true, color: "blue", unread: false,
    modelSelection: { instanceId: "claude", model: "test" }, messages: [],
    tasks: [
      { threadId: "atlas-main", title: "Atlas main", createdAt: 1 },
      { threadId: "atlas-ask", title: "Atlas approval", createdAt: 2, activity: "waiting-on-you" },
    ],
  } as Bot;
  const roomWithAsk = {
    id: "desk", threadId: "desk-main", name: "Desk", memberIds: ["scout", "atlas"], unread: false, createdAt: 1, messages: [],
    tasks: [{ threadId: "desk-ask", title: "Room question", createdAt: 1, activity: "waiting-on-you" }],
  };
  const renderWide = (of: Bot, team = false) => flushSync(() => root.render(createElement(StoreContext.Provider,
    { value: { state: { ...initialState, bots: [of, other], groups: [roomWithAsk], ...(team ? { config: { ...initialState.config, team: { id: "acme", name: "Acme" } } } : {}) } as unknown as AppState, dispatch, flushBotPatches: vi.fn(), refreshInstances: vi.fn(), refreshModels: vi.fn() } as never },
    createElement(ChatHeadPill, { bot: of, avatar: { state: "idle", motion: "none", motionKey: 0, animated: false } as never, privacy: null, onToggle }))));
  const text = () => host.textContent ?? "";

  it("lists only this bot's threads, with the same rows in the count, the narrowed list and the full list", () => {
    renderWide(bot);
    const more = host.querySelector<HTMLButtonElement>("[data-thread-more]")!;
    expect(more.textContent).toBe(t("task.moreCount", { count: 2 }));
    click(more);
    const narrowed = [...host.querySelectorAll("[role=group] button.min-w-0")].map((row) => row.textContent ?? "").join("");
    expect(host.querySelectorAll("[role=group] button.min-w-0")).toHaveLength(2);
    for (const foreign of ["Atlas approval", "Atlas main", "Room question"]) expect(text()).not.toContain(foreign);
    expect(narrowed).toContain("Approval needed");
    expect(text()).not.toContain(t("attention.title"));
    const showAll = host.querySelector("[data-thread-narrowed] button")!;
    expect(showAll.textContent).toBe(t("task.showAllThreads"));
    expect(showAll.textContent).not.toMatch(/\{\w+\}/);
    click(showAll);
    expect(host.querySelectorAll("[role=group] button.min-w-0")).toHaveLength(4);
    expect(text()).not.toContain("Atlas approval");
  });

  it("keeps other bots and rooms out of the list on both sides of a team conversation", () => {
    const shared: Bot = {
      ...bot, yourAccess: "chat", threadId: "team-main", mainThreadId: "team-main",
      tasks: [
        { threadId: "team-main", title: "Team chat", createdAt: 1, sharedChat: true },
        { threadId: "team-extra", title: "Team planning", createdAt: 2, sharedChat: true, activity: "waiting-on-you" },
        { threadId: "mine-a", title: "My notes", createdAt: 3, private: true },
        { threadId: "mine-b", title: "My draft", createdAt: 4, private: true, activity: "waiting-on-you" },
      ],
    } as Bot;
    setTeamChats({ teamId: "acme", member: true, opened: [], person: "ada@acme.test" });
    for (const [open, own] of [[shared, "Team planning"], [{ ...shared, threadId: "mine-a" } as Bot, "My draft"]] as const) {
      flushSync(() => root.render(null));
      renderWide(open, true);
      expect(host.querySelector("[data-thread-more]")!.textContent).toBe(t("task.moreCount", { count: 1 }));
      click(host.querySelector("[data-thread-more]"));
      expect(host.querySelectorAll("[role=group] button.min-w-0")).toHaveLength(1);
      expect(text()).toContain(own);
      for (const foreign of ["Atlas approval", "Room question"]) expect(text()).not.toContain(foreign);
    }
  });
});
