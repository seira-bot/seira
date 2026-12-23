// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Bot, Group } from "@/state/store";
import { failedComposerSends, getDraft, getDraftAttachments, openDraftWorkspace, rememberFailedComposerSend, restoreComposerDraft } from "@/lib/drafts";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), queued: [] as Array<{ queueId: string; text: string }> }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: { ...original.initialState, bots: [scout], pendingQueued: { [scout.threadId]: fixture.queued } }, dispatch: fixture.dispatch }) };
});
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/use-mention-tools", () => ({ useMentionTools: () => [] }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("./CallView", () => ({ CallButton: () => null }));
vi.mock("./GroupCallView", () => ({ GroupCallButton: () => null }));

import { startCloudSetup } from "./CloudIntent";
import { Composer } from "./Composer";
import { RoomThreadPanel } from "./RoomThreadPanel";

const A = "00000000-0000-4000-8000-00000000000a", B = "00000000-0000-4000-8000-00000000000b";
const scout: Bot = {
  id: "scout", threadId: "scout-thread", name: "Scout", title: "", description: "",
  color: "blue", notifications: false, unread: false, busy: false, messages: [], modelSelection: { instanceId: "fixture", model: "fake" },
};
const room: Group = {
  id: "room", threadId: "room-thread", name: "Launch", memberIds: [scout.id], defaultResponder: { kind: "mentions" }, bulletin: "",
  unread: false, createdAt: 1, messages: [{ id: "root", role: "user", kind: "text", text: "Who checks?", at: 1 }],
};
const DRAFT = "bot:scout:scout-thread", REPLY = "room-thread:room-thread:root";

let root: Root, container: HTMLDivElement;
const sent = (type: string) => fixture.dispatch.mock.calls.map(([action]) => action).findLast((action) => action.type === type);
const pressEnter = () => act(() => { container.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
const open = (workspace: string) => act(() => openDraftWorkspace(workspace));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("fetch", () => Promise.resolve(new Response("{}")));
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  open(A);
  fixture.queued = [];
  act(() => restoreComposerDraft(DRAFT, { text: "", attachments: [] }));
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("gives a send that fails after a switch back to the workspace it was sent from", () => {
  act(() => root.render(createElement(Composer, { bot: scout })));
  act(() => restoreComposerDraft(DRAFT, { text: "For A", attachments: [] }));
  pressEnter();
  const first = sent("send");
  act(() => restoreComposerDraft(DRAFT, { text: "", attachments: [] }));
  open(B);
  act(() => first.onError());
  expect(getDraft(localStorage, DRAFT)).toBe("");
  expect(failedComposerSends(DRAFT)).toEqual([]);
  open(A);
  expect(getDraft(localStorage, DRAFT)).toBe("For A");
});

it("lists a retry that fails after a switch in the workspace it was sent from", () => {
  const failed = { sendId: "send-1", text: "Not sent in A", requestText: "Not sent in A", threadId: scout.threadId };
  act(() => root.render(createElement(Composer, { bot: scout })));
  act(() => { rememberFailedComposerSend(DRAFT, failed); });
  act(() => { [...container.querySelectorAll("button")].find((button) => button.textContent === "Retry")!.click(); });
  expect(failedComposerSends(DRAFT)).toEqual([]);
  open(B);
  act(() => sent("send").onError());
  expect(failedComposerSends(DRAFT)).toEqual([]);
  open(A);
  expect(failedComposerSends(DRAFT)).toMatchObject([failed]);
});

it("hands a queued message back in the workspace it was taken back in", () => {
  fixture.queued = [{ queueId: "q-1", text: "Queued in A" }];
  act(() => root.render(createElement(Composer, { bot: scout })));
  act(() => { container.querySelector<HTMLButtonElement>('button[aria-label^="Edit"]')!.click(); });
  open(B);
  act(() => sent("cancelQueued").onCancelled());
  expect(getDraft(localStorage, DRAFT)).toBe("");
  open(A);
  expect(getDraft(localStorage, DRAFT)).toBe("Queued in A");
});

it("puts a failed cloud setup job back in the workspace it was given in", () => {
  startCloudSetup("Sort my mail", { bots: [scout], selectedId: scout.id }, fixture.dispatch);
  open(B);
  act(() => sent("send").onError());
  expect(getDraft(localStorage, DRAFT)).toBe("");
  open(A);
  expect(getDraft(localStorage, DRAFT)).toContain("Sort my mail");
});

it("puts a failed room thread reply back in the workspace it was sent from", () => {
  act(() => root.render(createElement(RoomThreadPanel, { group: room, members: [scout], rootId: "root", dispatch: fixture.dispatch })));
  act(() => restoreComposerDraft(REPLY, { text: "Reply in A", attachments: [] }));
  pressEnter();
  open(B);
  act(() => sent("sendGroup").onError());
  expect(getDraft(localStorage, REPLY)).toBe("");
  open(A);
  expect(getDraft(localStorage, REPLY)).toBe("Reply in A");
});

it.each(["picked", "dropped"])("attaches a %s file in the workspace that was open then", async (how) => {
  let answer: ((response: Response) => void) | undefined;
  vi.stubGlobal("fetch", (path: string) => (path.startsWith("/api/files") ? new Promise<Response>((resolve) => { answer = resolve; }) : Promise.resolve(new Response("{}"))));
  act(() => root.render(createElement(Composer, { bot: scout })));
  const files = [new File(["%PDF"], "plan.pdf", { type: "application/pdf" })];
  await act(async () => {
    if (how === "picked") {
      const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
      Object.defineProperty(input, "files", { configurable: true, value: files });
      input.dispatchEvent(new Event("change", { bubbles: true }));
    } else {
      window.dispatchEvent(Object.assign(new Event("drop", { cancelable: true }), { dataTransfer: { types: ["Files"], files } }));
    }
  });
  await vi.waitFor(() => expect(answer).toBeDefined());
  open(B);
  await act(async () => { answer!(new Response(JSON.stringify({ path: "/files/plan.pdf", name: "plan.pdf", bytes: 4 }))); await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(getDraftAttachments(localStorage, DRAFT)).toEqual([]);
  open(A);
  expect(getDraftAttachments(localStorage, DRAFT)).toMatchObject([{ name: "plan.pdf" }]);
});
