// @vitest-environment happy-dom
// The composer: one card with the field above a bar holding a round + (attach, something to make, how to work on it), a chip for a
// mode only while it is on, and one round button in the bot's tone that calls, sends or stops.
// Advanced mode has the same +, and its own chips after it.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Group } from "@/state/store";
import { chooseFollowUp } from "@/lib/follow-up";
import { restoreComposerDraft } from "@/lib/drafts";
import { setCallMode } from "@/lib/call-mode";
import { userBubbleTone } from "@/lib/user-bubble-tone";
import { BOT_BUTTON, botButtonTone } from "@/lib/bot-button";

const fixture = vi.hoisted(() => ({
  advanced: false,
  admin: true,
  agentsMcp: true,
  dispatch: vi.fn(),
  call: null as Record<string, unknown> | null,
  groupCall: null as Record<string, unknown> | null,
  liveCall: null as unknown,
  config: undefined as unknown,
  board: vi.fn(async (_threadId: string) => ({ id: "wb1" })),
  doc: vi.fn(async (_threadId: string) => ({ id: "doc1" })),
  sheet: vi.fn(async (_threadId: string) => ({ id: "sht1" })),
}));
const ENGINE = "claude-3f0c2b1e-9d1a-4c55-8a51-0a3a6f1e2b7c";
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({
    state: { ...original.initialState, config: fixture.config ?? original.initialState.config, bots: [bot, peer], liveCall: fixture.liveCall, instances: [{
      instanceId: ENGINE, driverKind: "claudeAgent", displayName: "Claude", capabilities: { agentsMcp: fixture.agentsMcp },
    }] },
    dispatch: fixture.dispatch,
  }) };
});
vi.mock("@/state/whiteboard-boards", () => ({ createAndOpenWhiteboard: (threadId: string) => fixture.board(threadId) }));
vi.mock("@/state/documents", () => ({ createAndOpenDocument: (threadId: string) => fixture.doc(threadId) }));
vi.mock("@/state/sheets", () => ({ createAndOpenSheet: (threadId: string) => fixture.sheet(threadId) }));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/cloud-guest", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/cloud-guest")>(), useReactor: () => "user" }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.admin }));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => fixture.advanced, setAdvancedMode: vi.fn() }));
vi.mock("./CallView", () => ({ CallButton: (props: Record<string, unknown>) => {
  fixture.call = props;
  return null;
} }));
vi.mock("./GroupCallView", () => ({ GroupCallButton: (props: Record<string, unknown>) => {
  fixture.groupCall = props;
  return null;
} }));

import { Composer } from "./Composer";

const bot: Bot = {
  id: "atlas", threadId: "atlas-thread", name: "Atlas", title: "", description: "",
  color: "purple", notifications: false, unread: false, busy: false, messages: [], approvalMode: "ask",
  modelSelection: { instanceId: ENGINE, model: "fake" },
};
const peer: Bot = { ...bot, id: "juniper", threadId: "juniper-thread", name: "Juniper", color: "teal" };
const room: Group = {
  id: "room", threadId: "room-thread", name: "Launch planning", memberIds: [bot.id, peer.id],
  defaultResponder: { kind: "member", botId: bot.id }, bulletin: "", unread: false,
  createdAt: 1, setupCompletedAt: 1, messages: [],
};

let root: Root;
let container: HTMLDivElement;
const render = (props: Parameters<typeof Composer>[0]) => flushSync(() => root.render(createElement(Composer, props)));
const plus = () => container.querySelector<HTMLElement>("[data-composer-plus]")?.closest("button") ?? null;
const menu = () => document.body.querySelector<HTMLElement>("[data-composer-menu]");
const popover = () => document.body.querySelector<HTMLElement>('[data-sidebar-popover-menu="anchored"]');
const item = (key: string) => document.body.querySelector<HTMLButtonElement>(`[data-menu-key="${key}"]`);
const click = (element: Element | null) => {
  if (!element) throw new Error("nothing to click");
  flushSync(() => (element as HTMLElement).click());
};
/** The bot's own button: its bubble's fill and ink, with the darker hover and press steps. */
function expectBotButton(button: HTMLElement | null, color: Bot["color"]) {
  const tone = botButtonTone(color);
  expect(button?.className.split(" ")).toContain(BOT_BUTTON);
  expect(button?.style.getPropertyValue("--bot-button")).toBe(tone.fill);
  expect(button?.style.getPropertyValue("--bot-button-ink")).toBe(tone.ink);
  expect(button?.style.getPropertyValue("--bot-button-hover")).toBe(tone.hover);
  expect(button?.style.getPropertyValue("--bot-button-pressed")).toBe(tone.pressed);
}
const sendButton = () => container.querySelector<HTMLButtonElement>('button[aria-label="Send message"]');

const type = (text: string) => flushSync(() => {
  const input = container.querySelector("textarea")!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, text);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});
const enter = () => flushSync(() => container.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));

function openPlus() {
  click(plus());
  expect(menu()).not.toBeNull();
}

beforeEach(() => {
  fixture.advanced = false;
  fixture.admin = true;
  fixture.agentsMcp = true;
  fixture.liveCall = null;
  fixture.config = undefined;
  setCallMode("turns");
  fixture.call = null;
  fixture.groupCall = null;
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  for (const id of [`bot:${bot.id}:${bot.threadId}`, `group:${room.id}:${room.threadId}`]) restoreComposerDraft(id, { text: "", attachments: [] });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("the Simple composer in a bot chat", () => {
  it("is one card: the field above a bar with a round +, and one round slot in the bot's tone", () => {
    render({ bot });
    expect(plus()?.getAttribute("aria-label")).toBe("Add");
    const pill = container.querySelector('[data-tour="composer"]')!.className.split(" ");
    expect(pill).toEqual(expect.arrayContaining(["rounded-[22px]", "bg-composer", "ring-1", "ring-hairline", "focus-within:ring-ink/[0.3]",
      "[transition:border-radius_300ms,box-shadow_150ms]"]));
    expect(pill.filter((name) => name.startsWith("shadow"))).toEqual(["shadow-[0_2px_8px_-1px_rgb(0_0_0/0.05),0_1px_2px_rgb(0_0_0/0.03),0_0_0_1px_rgb(228_228_228/0.04)]"]);
    expect(container.querySelector("[data-composer-row]")!.className).not.toContain("flex-wrap");
    expect(container.querySelector("[data-composer-plus]")!.className.split(" ")).toEqual(expect.arrayContaining(["size-8", "text-ink-tertiary"]));
    expect(container.querySelector("[data-composer-slot]")!.getAttribute("data-composer-slot")).toBe("voice");
    expect(container.querySelector('button[aria-label="Attach a file"]')).toBeNull();
    expect(container.querySelector("[data-composer-mode]")).toBeNull();
    expect(container.querySelector("[data-approval-chip]")).toBeNull();
    const tone = userBubbleTone("purple");
    expect(fixture.call).toMatchObject({ bot: { id: "atlas" }, placement: "composer", fill: tone.background, ink: tone.ink });
    openPlus();
    expect([...menu()!.querySelectorAll("[data-menu-key]")].map((row) => row.getAttribute("data-menu-key"))).toEqual(["attach", "document", "sheet", "whiteboard", "goal", "learn"]);
    expect([...menu()!.querySelectorAll("[data-menu-key]")].map((row) => row.textContent)).toEqual(["Attach filesor drop them here", "DocumentReports, briefs and notes", "SheetTables, budgets and trackers", "WhiteboardDiagrams and sketches", "Work until doneKeeps going until the goal is met", "Teach a taskTurns this chat into a skill Atlas can repeat"]);
    expect(menu()!.textContent).toContain("Make with Atlas");
    expect(menu()!.textContent).toContain("How to work on this");
    expect(menu()!.textContent).toContain("Type/for commands and skills");
    const row = menu()!.querySelector("[data-menu-key='attach']")!.className.split(" ");
    expect(row).toEqual(expect.arrayContaining(["min-h-9", "gap-2.5", "px-2"]));
    expect(menu()!.className.split(" ")).toEqual(expect.arrayContaining(["popover-surface", "bg-menu", "w-[348px]", "max-w-[calc(100cqi-1rem)]"]));
  });

  it.each([
    ["document", "Document", "What should the document cover?"],
    ["sheet", "Sheet", "What should the sheet track?"],
    ["whiteboard", "Whiteboard", "What should we draw?"],
  ])("asks what the %s is for, and sends the words as its command", (key, name, asks) => {
    render({ bot });
    openPlus();
    click(item(key));
    expect(fixture.board).not.toHaveBeenCalled();
    const chip = container.querySelector<HTMLButtonElement>("[data-composer-mode]")!;
    expect(chip.textContent).toBe(name);
    expect(chip.getAttribute("aria-label")).toBe(`Turn off ${name}`);
    expect(container.querySelector("textarea")!.getAttribute("placeholder")).toBe(asks);
    enter();
    expect(fixture.dispatch, "nothing to make yet").not.toHaveBeenCalled();
    type("rival prices");
    enter();
    expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "send", text: `/${key} rival prices`, mode: "chat" }));
    expect(container.querySelector("[data-composer-mode]"), "one message only").toBeNull();
  });

  it("opens a blank one without a message, in the thread of the chat it is in", () => {
    render({ bot });
    openPlus();
    click(item("whiteboard"));
    click([...container.querySelectorAll("button")].find((one) => one.textContent === "Open a blank one")!);
    expect(fixture.board).toHaveBeenCalledExactlyOnceWith("atlas-thread");
    expect(container.querySelector("[data-composer-mode]")).toBeNull();
    render({ group: room, members: [bot, peer] });
    openPlus();
    click(item("document"));
    click([...container.querySelectorAll("button")].find((one) => one.textContent === "Open a blank one")!);
    expect(fixture.doc).toHaveBeenCalledExactlyOnceWith("room-thread");
  });

  it("opens a blank one straight away when the bot has no tools to make it", () => {
    fixture.agentsMcp = false;
    render({ bot });
    openPlus();
    click(item("sheet"));
    expect(fixture.sheet).toHaveBeenCalledExactlyOnceWith("atlas-thread");
    expect(container.querySelector("[data-composer-mode]")).toBeNull();
  });

  it("says so in plain words when the whiteboard could not be made", async () => {
    fixture.board.mockRejectedValueOnce(new Error("no"));
    fixture.agentsMcp = false;
    render({ bot });
    openPlus();
    click(item("whiteboard"));
    await Promise.resolve();
    await Promise.resolve();
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "error", message: "Couldn't make a whiteboard. Try again." });
  });

  it("keeps what is typed when Teach a task turns on, and sends it as /learn, also with no words", () => {
    restoreComposerDraft(`bot:${bot.id}:${bot.threadId}`, { text: "how I file expenses", attachments: [] });
    render({ bot });
    openPlus();
    click(item("learn"));
    expect(container.querySelector("textarea")!.value).toBe("how I file expenses");
    enter();
    expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "send", text: "/learn how I file expenses" }));
    openPlus();
    click(item("learn"));
    expect(container.querySelector("textarea")!.getAttribute("placeholder")).toBe("Which task should Atlas learn?");
    click(sendButton());
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ type: "send", text: "/learn" }));
  });

  it("holds one mode at a time, and picking the one that is on turns it off", () => {
    render({ bot });
    const mode = () => container.querySelector("[data-composer-mode]")?.getAttribute("data-composer-mode");
    for (const [key, on] of [["goal", "goal"], ["sheet", "sheet"], ["sheet", undefined]] as const) {
      openPlus();
      click(item(key));
      expect(mode()).toBe(on);
    }
  });

  it("opens the file picker straight from the + when attaching is its only row", () => {
    fixture.config = { features: { skillAuthoring: false } };
    const picker = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
    render({ group: { ...room, dm: true }, members: [bot, peer] });
    const attach = container.querySelector<HTMLButtonElement>('button[aria-label="Attach files"]')!;
    expect(attach.getAttribute("aria-haspopup")).toBeNull();
    click(attach);
    expect(picker).toHaveBeenCalledOnce();
    expect(menu()).toBeNull();
  });

  it("asks for something to add while the bot works, and says on Send when the message goes", () => {
    restoreComposerDraft(`bot:${bot.id}:${bot.threadId}`, { text: "and this", attachments: [] });
    render({ bot: { ...bot, busy: true } });
    expect(container.querySelector("textarea")!.getAttribute("placeholder")).toBe("Add something for Atlas");
    expect(sendButton()!.getAttribute("title")).toBe("Send after (Enter)");
  });

  it("rounds its corners in from 22 to 18 once the message takes a second line", () => {
    restoreComposerDraft(`bot:${bot.id}:${bot.threadId}`, { text: "one\ntwo", attachments: [] });
    render({ bot });
    const pill = container.querySelector('[data-tour="composer"]')!;
    expect(pill.hasAttribute("data-multiline")).toBe(true);
    expect(pill.className.split(" ")).toContain("rounded-[18px]");
  });

  it("sets the composer on plain canvas from its top edge down, and fades the transcript out above it", () => {
    render({ bot });
    const backdrop = container.querySelector("[data-composer-backdrop]")!.className.split(" ");
    expect(backdrop).toEqual(expect.arrayContaining(["bg-app", "top-0", "-bottom-4", "-left-5", "-right-5"]));
    expect(backdrop.some((name) => /gradient|blur|^from-|^to-|^opacity/.test(name))).toBe(false);
    expect(container.querySelector("[data-composer-fade]")!.className.split(" ")).toEqual(expect.arrayContaining(["bottom-full", "bg-linear-to-t", "from-app", "to-transparent"]));
  });

  it("attaches through the same file picker as the paperclip", () => {
    const picker = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {});
    render({ bot });
    openPlus();
    click(item("attach"));
    expect(picker).toHaveBeenCalledOnce();
    expect(plus()?.getAttribute("aria-expanded")).toBe("false");
  });

  it("turns its round button into Send while there is text, in the bot's colour", () => {
    restoreComposerDraft(`bot:${bot.id}:${bot.threadId}`, { text: "hello", attachments: [] });
    render({ bot });
    const send = sendButton()!;
    expect(send.className.split(" ")).toContain("size-8");
    expect(send.closest("[data-composer-slot]")!.getAttribute("data-composer-slot")).toBe("send");
    expectBotButton(send, "purple");
    expect(send.className).not.toMatch(/\bbg-accent\b|brightness/);
    expect(fixture.call).toBeNull();
    render({ bot: { ...bot, color: "yellow" } });
    expectBotButton(sendButton(), "yellow");
  });

  it("keeps Stop in one place left of the round slot for as long as the bot works, whatever is in the field", () => {
    const draft = `bot:${bot.id}:${bot.threadId}`;
    const busy = { ...bot, busy: true };
    const stop = () => container.querySelector<HTMLButtonElement>("[data-composer-stop]");
    const actions = () => [...container.querySelector("[data-composer-actions]")!.children];
    render({ bot });
    expect(stop()).toBeNull();
    render({ bot: busy });
    expect(actions().at(-2)).toBe(stop());
    expect(actions().at(-1)!.matches("[data-composer-slot]"), "the round slot stays last, where it was").toBe(true);
    expect(stop()!.textContent).toBe("Stop");
    expect(stop()!.getAttribute("aria-label")).toBe("Stop Atlas");
    expect(fixture.call).toMatchObject({ bot: { id: "atlas" }, placement: "composer" });
    click(stop());
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "interrupt", botId: "atlas", threadId: "atlas-thread" });

    const same = stop();
    fixture.call = null;
    restoreComposerDraft(draft, { text: "and also this", attachments: [] });
    render({ bot: { ...busy, color: "teal" } });
    expect(actions().at(-2)).toBe(same);
    expect(actions().at(-1)!.contains(sendButton())).toBe(true);
    expect(sendButton()).not.toBeNull();
    expect(fixture.call, "Send takes Talk's place").toBeNull();
  });

  it("keeps a picked Start over for the work it was picked for, and never passes it to later work", () => {
    const draft = `bot:${bot.id}:${bot.threadId}`;
    const during = (turnStartedAt: number) => ({ ...bot, busy: true, tasks: [{ threadId: bot.threadId, title: "New thread", createdAt: 1, busy: true, turnStartedAt }] }) as Bot;
    const when = () => container.querySelector("[data-composer-when]")!.textContent;
    restoreComposerDraft(draft, { text: "and also this", attachments: [] });
    chooseFollowUp(bot.threadId, "restart", 10);
    render({ bot: during(10) });
    expect(when()).toBe("Start over");
    flushSync(() => root.unmount());
    root = createRoot(container);
    render({ bot: during(20) });
    expect(when()).toBe("Send after");
  });

  it("holds voice in its round slot while the field is empty and Send once there is text, also while the bot works", () => {
    const draft = `bot:${bot.id}:${bot.threadId}`;
    const state = () => container.querySelector("[data-composer-slot]")?.getAttribute("data-composer-slot");
    for (const busy of [false, true]) {
      restoreComposerDraft(draft, { text: "", attachments: [] });
      render({ bot: { ...bot, busy } });
      expect(state()).toBe("voice");
      restoreComposerDraft(draft, { text: "hello", attachments: [] });
      render({ bot: { ...bot, color: "teal", busy } });
      expect(state()).toBe("send");
    }
  });

  it("moves through the + menu rows with the arrow keys and closes on Escape, handing focus back to the +", () => {
    render({ bot });
    openPlus();
    const press = (key: string) => flushSync(() => menu()!.parentElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })));
    const rows = [...menu()!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    rows[0].focus();
    press("ArrowDown");
    expect(document.activeElement).toBe(rows[1]);
    press("Escape");
    expect(plus()!.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(plus());
  });

  it("shows the approval level as a chip only while this conversation overrides the bot, in the panel's words", () => {
    render({ bot: { ...bot, approvalMode: "full" } });
    expect(container.querySelector("[data-approval-chip]")).toBeNull();
    const task = { threadId: bot.threadId, title: "New thread", createdAt: 1 };
    render({ bot: { ...bot, tasks: [{ ...task, approvalMode: "full" }] } });
    const chip = container.querySelector("[data-approval-chip]")!;
    expect(chip.getAttribute("data-approval-chip")).toBe("full");
    expect(chip.textContent).toBe("Full access");
    click(chip.closest("button"));
    const level = popover()!;
    expect(level.textContent).toContain("Ask for approval");
    expect(level.textContent).toContain("Command allowlist");
    expect(level.querySelector('[data-menu-key="approval:full"] .lucide-check')).not.toBeNull();
    click(level.querySelector('[data-menu-key="approval:ask"]'));
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "updateTask", botId: "atlas", threadId: "atlas-thread", patch: { approvalMode: "ask" } });
  });

  it("shows Work until done as a chip with a × only while it is on, and turns it off from there", () => {
    restoreComposerDraft(`bot:${bot.id}:${bot.threadId}`, { text: "", attachments: [], channelMode: "goal" });
    render({ bot });
    const chip = container.querySelector<HTMLButtonElement>("[data-composer-mode]")!;
    expect(chip.textContent).toBe("Work until done");
    expect(chip.querySelector(".lucide-x")).not.toBeNull();
    expect(chip.getAttribute("aria-label")).toBe("Turn off Work until done");
    expect(container.querySelector("textarea")!.getAttribute("placeholder")).toBe("What should be finished? Atlas keeps going until it is done");
    click(chip);
    expect(container.querySelector("[data-composer-mode]")).toBeNull();
  });
});

describe("the composer after Set me up", () => {
  it("asks for the job and shows a chip to stop it while the conversation waits, and neither once it does not", () => {
    render({ bot: { ...bot, tasks: [{ threadId: bot.threadId, title: "New thread", createdAt: 1, setupRequest: { at: 2 } }] } });
    expect(container.querySelector("textarea")!.getAttribute("placeholder")).toBe("Tell Atlas what you'd like help with");
    expect(container.querySelector("[data-setup-request]")?.textContent).toContain("Atlas is ready to be set up");
    expect(container.querySelector(`[aria-label="Stop setting up Atlas"]`)).not.toBeNull();
    render({ bot: { ...bot, tasks: [{ threadId: bot.threadId, title: "New thread", createdAt: 1 }] } });
    expect(container.querySelector("textarea")!.getAttribute("placeholder")).toBe("Message Atlas");
    expect(container.querySelector("[data-setup-request]")).toBeNull();
  });
});

describe("the Simple composer in a group chat", () => {
  it("offers Work until done in the + menu, by the same name as in a bot chat, and keeps its chip in view while it is on", () => {
    render({ group: room, members: [bot, peer] });
    expect(container.querySelector("[data-composer-mode]")).toBeNull();
    expect(container.querySelector("textarea")!.getAttribute("placeholder")).toBe("Message Launch planning");
    expect(fixture.groupCall).toMatchObject({ group: { id: "room" }, placement: "composer", fill: "var(--color-accent)", ink: "var(--color-accent-ink)" });
    restoreComposerDraft(`group:${room.id}:${room.threadId}`, { text: "hello room", attachments: [] });
    render({ group: room, members: [bot, peer] });
    const send = sendButton()!;
    expect(send.className.split(" ")).not.toContain(BOT_BUTTON);
    expect(send.style.backgroundColor).toBe("var(--color-accent)");
    expect(send.style.color).toBe("var(--color-accent-ink)");
    restoreComposerDraft(`group:${room.id}:${room.threadId}`, { text: "", attachments: [] });
    render({ group: room, members: [bot, peer] });
    openPlus();
    expect([...menu()!.querySelectorAll("[data-menu-key]")].map((row) => row.getAttribute("data-menu-key"))).toEqual(["attach", "document", "sheet", "whiteboard", "goal", "learn"]);
    click(item("goal"));
    const chip = container.querySelector("[data-composer-mode]");
    expect(chip?.getAttribute("aria-label")).toBe("Turn off Work until done");
    expect(container.querySelector("textarea")!.getAttribute("placeholder")).toBe("What should be finished? Launch planning keeps going until it is done");
    openPlus();
    expect(item("goal")!.querySelector(".lucide-check")).not.toBeNull();
    click(chip);
    expect(container.querySelector("[data-composer-mode]")).toBeNull();
  });

  it("keeps the room's @ hint only when the room answers to mentions", () => {
    render({ group: { ...room, defaultResponder: { kind: "mentions" } }, members: [bot, peer] });
    expect(container.querySelector("textarea")!.getAttribute("placeholder")).toBe("Message Launch planning (@ to bring a bot in)");
  });
});

describe("the Advanced composer", () => {
  it("has the same + menu, with nothing to make in a one-on-one chat with a person", () => {
    fixture.advanced = true;
    render({ bot });
    openPlus();
    expect([...menu()!.querySelectorAll("[data-menu-key]")].map((row) => row.getAttribute("data-menu-key"))).toEqual(["attach", "document", "sheet", "whiteboard", "goal", "learn"]);
    render({ group: { ...room, dm: true }, members: [bot, peer] });
    expect(item("whiteboard")).toBeNull();
    expect(item("goal")).toBeNull();
  });

  it("keeps the approval chip and the call button beside the +, on Simple's card", () => {
    fixture.advanced = true;
    render({ bot });
    expect(plus()).not.toBeNull();
    expect(container.querySelector('[data-tour="composer"]')!.className.split(" ")).toEqual(expect.arrayContaining(["rounded-[22px]", "bg-composer", "ring-1"]));
    expect(container.querySelector('button[aria-label="Attach a file"], button[aria-label="Formatting"]')).toBeNull();
    expect(container.querySelector('[aria-haspopup="menu"][aria-label$="for Claude"]')).not.toBeNull();
    expect(fixture.call).toMatchObject({ placement: "composer" });
    expect(container.querySelector("[data-composer-backdrop]")!.className.split(" ")).toContain("-bottom-4");
  });

  it("leaves Teach a task out when skill authoring is off", () => {
    fixture.advanced = true;
    fixture.config = { features: { skillAuthoring: false } };
    render({ bot });
    openPlus();
    expect(item("goal")).not.toBeNull();
    expect(item("learn")).toBeNull();
  });

  it("leaves Teach a task out when the bot's engine can't run agents", () => {
    fixture.advanced = true;
    fixture.agentsMcp = false;
    render({ bot });
    openPlus();
    expect(item("goal")).not.toBeNull();
    expect(item("learn")).toBeNull();
  });

  it("sends with the bot's own button too, and keeps the accent in a room", () => {
    fixture.advanced = true;
    restoreComposerDraft(`bot:${bot.id}:${bot.threadId}`, { text: "hello", attachments: [] });
    render({ bot: { ...bot, color: "teal" } });
    const send = sendButton()!;
    expect(send.className.split(" ")).toContain("size-8");
    expectBotButton(send, "teal");
    expect(send.className).not.toMatch(/\bbg-accent\b|text-white/);
    restoreComposerDraft(`group:${room.id}:${room.threadId}`, { text: "hello room", attachments: [] });
    render({ group: room, members: [bot, peer] });
    expect(sendButton()!.className.split(" ")).not.toContain(BOT_BUTTON);
    expect(sendButton()!.style.backgroundColor).toBe("var(--color-accent)");
  });

  it("keeps the room's header call button", () => {
    fixture.advanced = true;
    render({ group: room, members: [bot, peer] });
    expect(fixture.groupCall).toBeNull();
  });

  it("rounds its card in to 18 once the message takes a second line, as Simple's does", () => {
    fixture.advanced = true;
    restoreComposerDraft(`bot:${bot.id}:${bot.threadId}`, { text: "one\ntwo", attachments: [] });
    render({ bot });
    expect(container.querySelector('[data-tour="composer"]')!.className.split(" ")).toContain("rounded-[18px]");
  });
});

it.each([false, true])("keeps Call for a shared viewer without Stop permission (waiting for teammates: %s)", waiting => {
  fixture.admin = false;
  fixture.config = { team: true };
  const shared: Bot = { ...bot, tasks: [{ threadId: bot.threadId, title: "Shared", createdAt: 1, busy: !waiting, waitingForTeammates: waiting, askedBy: { id: "other-person", name: "Other person" } }] };
  restoreComposerDraft(`bot:${bot.id}:${bot.threadId}`, { text: "", attachments: [] });
  render({ bot: shared });
  expect(container.querySelector("[data-composer-stop]")).toBeNull();
  expect(fixture.call).toMatchObject({ bot: { id: "atlas" }, placement: "composer" });
});
