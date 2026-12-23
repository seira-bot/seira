// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Group, Message } from "@/state/store";
import { failedComposerSends, rememberFailedComposerSend, restoreComposerDraft } from "@/lib/drafts";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), bots: [] as unknown[], heldBots: [] as string[] }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({
    state: { ...original.initialState, bots: fixture.bots, config: { heldBots: fixture.heldBots } }, dispatch: fixture.dispatch,
  }) };
});
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/use-mention-tools", () => ({ useMentionTools: () => [] }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("./CallView", () => ({ CallButton: () => null }));
vi.mock("./GroupCallView", () => ({ GroupCallButton: () => null }));

import { Composer } from "./Composer";
import { RoomThreadPanel } from "./RoomThreadPanel";

const bots: Bot[] = ["Ada", "Bo", "Cy", "Dee", "Eli", "Fay"].map((name) => ({
  id: name.toLowerCase(), threadId: `${name}-thread`, name, title: "", description: "", section: name === "Fay" ? "Design" : "Research",
  color: "blue", notifications: false, unread: false, busy: false, messages: [], modelSelection: { instanceId: "fixture", model: "fake" },
}));
const line: Message = { id: "root", role: "user", kind: "text", text: "Who checks this?", at: 1 };
const room: Group = {
  id: "room", threadId: "room-thread", name: "Launch", memberIds: bots.map(({ id }) => id),
  defaultResponder: { kind: "member", botId: bots[0]!.id }, bulletin: "", unread: false, createdAt: 1, setupCompletedAt: 1, messages: [line],
};
const draft = `group:${room.id}:${room.threadId}`, threadDraft = `room-thread:${room.threadId}:root`;
const file = { id: "f1", kind: "file" as const, name: "brief.pdf", path: "/tmp/brief.pdf", size: 4 };

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("fetch", () => Promise.resolve(new Response("{}")));
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  fixture.bots = bots;
  fixture.heldBots = [];
  for (const id of [draft, threadDraft]) restoreComposerDraft(id, { text: "", attachments: [] });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  for (const id of [draft, threadDraft]) restoreComposerDraft(id, { text: "", attachments: [] });
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const input = () => container.querySelector("textarea")!;
const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]');
const press = (label: string) => flushSync(() => [...dialog()!.querySelectorAll("button")].find((button) => button.textContent === label)!.click());
const sent = () => fixture.dispatch.mock.calls.map(([action]) => action).filter((action) => action.type === "sendGroup");
function say(draftId: string, text: string, attachments: (typeof file)[] = []) {
  flushSync(() => restoreComposerDraft(draftId, { text, attachments }));
  input().focus();
  flushSync(() => input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
}

describe("the group chat's message box", () => {
  const render = (group = room) => flushSync(() => root.render(createElement(Composer, { group, members: bots })));

  it.each(["@everyone", "@room", "@all"])("asks before %s wakes more bots than the cap, and sends once on yes", (tag) => {
    render();
    say(draft, `${tag} standup`, [file]);
    expect(sent()).toEqual([]);
    expect(dialog()!.textContent).toContain("6 bots");
    press("Send");
    expect(sent()).toEqual([expect.objectContaining({ groupId: room.id, text: expect.stringMatching(new RegExp(`^${tag} standup[\\s\\S]*brief\\.pdf`)) })]);
    expect(dialog()).toBeNull();
    expect(input().value).toBe("");
    expect(document.activeElement).toBe(input());
  });

  it("keeps the words, the file and the cursor on Cancel, and asks again", () => {
    render();
    say(draft, "@everyone standup", [file]);
    press("Cancel");
    expect(dialog()).toBeNull();
    expect(sent()).toEqual([]);
    expect(input().value).toBe("@everyone standup");
    expect(container.textContent).toContain("brief.pdf");
    expect(document.activeElement).toBe(input());
    say(draft, input().value);
    expect(dialog()).not.toBeNull();
  });

  it("sends at once at the cap, for a stop, for a goal and for bots named one by one", () => {
    render();
    const lines = ["@Research standup", "@everyone stop", "/goal @everyone ship it", bots.map(({ name }) => `@${name}`).join(" ")];
    for (const text of lines) say(draft, text);
    expect(dialog()).toBeNull();
    expect(sent()).toHaveLength(lines.length);
  });

  it("counts only the bots that would answer", () => {
    fixture.heldBots = ["ada"];
    render();
    say(draft, "@everyone standup");
    expect(dialog()).toBeNull();
    expect(sent()).toHaveLength(1);
  });

  it("does not ask again when a line that failed to send is tried again", () => {
    rememberFailedComposerSend(draft, { sendId: "s1", text: "@everyone standup", requestText: "@everyone standup", threadId: room.threadId });
    expect(failedComposerSends(draft)).toHaveLength(1);
    render();
    flushSync(() => [...container.querySelectorAll("button")].find((button) => /retry|try again/i.test(button.textContent ?? ""))!.click());
    expect(dialog()).toBeNull();
    expect(sent()).toEqual([expect.objectContaining({ sendId: "s1", text: "@everyone standup" })]);
  });
});

describe("a thread's reply box", () => {
  beforeEach(() => flushSync(() => root.render(createElement(RoomThreadPanel, { group: room, members: bots, rootId: "root", dispatch: fixture.dispatch }))));

  it("asks too, and Escape keeps the reply and the open thread", () => {
    say(threadDraft, "@all check this");
    expect(sent()).toEqual([]);
    flushSync(() => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(dialog()).toBeNull();
    expect(fixture.dispatch).not.toHaveBeenCalled();
    expect(input().value).toBe("@all check this");
    expect(document.activeElement).toBe(input());
  });

  it("sends the reply to its thread on yes", () => {
    say(threadDraft, "@all check this");
    press("Send");
    expect(sent()).toEqual([expect.objectContaining({ text: "@all check this", threadRootId: "root" })]);
    expect(input().value).toBe("");
  });
});
