// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { draftRevision, getDraft, openDraftWorkspace, recoverFailedComposerSend, setDraft, setDraftAttachments, setDraftChannelMode } from "@/lib/drafts";
import type { NewQueuedMessage } from "@/lib/saved-queue";

const queueMessage = vi.fn<(message: NewQueuedMessage) => Promise<boolean>>(async () => true);
vi.mock("@/lib/saved-copy-page", () => ({ queueMessage }));
let canWrite: boolean | null = true;
vi.mock("@/lib/cloud-guest", async (original) => ({ ...await original<typeof import("@/lib/cloud-guest")>(), useCanWriteIn: () => canWrite }));
const { SavedComposer } = await import("./SavedComposer");

const DRAFT = "bot:nova:main";
let host: HTMLElement, root: Root;
const draw = (listed = true) => flushSync(() => root.render(createElement(SavedComposer, { chat: { ownerId: "nova", threadId: "main", name: "Nova", messages: [] }, room: false, listed })));
const field = () => host.querySelector("textarea")!;
const button = () => host.querySelector("button")!;
const type = (text: string) => flushSync(() => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field(), text);
  field().dispatchEvent(new Event("input", { bubbles: true }));
});
const settle = async () => { for (let i = 0; i < 5; i += 1) await new Promise((done) => setTimeout(done, 0)); flushSync(() => {}); };

beforeEach(() => {
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  openDraftWorkspace("00000000-0000-4000-8000-00000000000a");
  setDraft(localStorage, DRAFT, "");
  setDraftAttachments(localStorage, DRAFT, []);
  setDraftChannelMode(localStorage, DRAFT, "chat");
  queueMessage.mockClear();
  canWrite = true;
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  draw();
});
afterEach(() => { root.unmount(); host.remove(); vi.unstubAllGlobals(); });

it("queues the words for the saved chat, and empties the field", async () => {
  type("  Hello  ");
  expect(getDraft(localStorage, DRAFT)).toBe("  Hello  ");
  field().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await settle();
  expect(queueMessage).toHaveBeenCalledOnce();
  expect(queueMessage.mock.calls[0]![0]).toMatchObject({ text: "Hello", ownerId: "nova", threadId: "main", room: false });
  expect(field().value).toBe("");
  expect(getDraft(localStorage, DRAFT)).toBe("");
});

it("gives the words back when this device could not keep them", async () => {
  queueMessage.mockResolvedValueOnce(false);
  type("Hello");
  button().click();
  await settle();
  expect(field().value).toBe("Hello");
  expect(host.textContent).toContain("Couldn’t keep this message");
});

it.each<[string, () => void]>([
  ["a command", () => type("/goal ship it")],
  ["a draft with a file", () => { setDraftAttachments(localStorage, DRAFT, [{ kind: "file", id: "f", path: "/f.txt", name: "f.txt", size: 1 } as never]); }],
  ["a goal", () => { setDraftChannelMode(localStorage, DRAFT, "goal"); }],
])("does not queue %s", async (_name, make) => {
  setDraft(localStorage, DRAFT, "words");
  make();
  root.unmount();
  root = createRoot(host);
  draw();
  expect(field().value).not.toBe("");
  expect(button().disabled).toBe(true);
  field().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await settle();
  expect(queueMessage).not.toHaveBeenCalled();
  expect(host.textContent).toContain("Text only until Seira connects");
});

it.each([["a chat this person may not write in", false, true], ["a chat that is not in the saved list", true, false]])("takes no words for %s", (_name, allowed, listed) => {
  canWrite = allowed;
  draw(listed);
  expect(field().disabled).toBe(true);
  expect(button().disabled).toBe(true);
});

it("a draft that came back from a send the server may have taken goes out under the same id", async () => {
  recoverFailedComposerSend({ draftId: DRAFT, revision: draftRevision(DRAFT), text: "Hello", sendId: "send-before-restart", attachments: [] } as never);
  draw();
  button().click();
  await settle();
  expect(queueMessage.mock.calls[0]![0]).toMatchObject({ id: "send-before-restart", text: "Hello" });
  type("Another");
  button().click();
  await settle();
  expect(queueMessage.mock.calls[1]![0].id).not.toBe("send-before-restart");
});
