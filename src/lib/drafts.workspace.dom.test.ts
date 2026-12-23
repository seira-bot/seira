// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Attachment } from "./composer-attachments";

const A = "00000000-0000-4000-8000-00000000000a", B = "00000000-0000-4000-8000-00000000000b";
const ID = "bot:nova:main";
const report: Attachment = { kind: "file", id: "file-1", path: "/files/report.pdf", name: "report.pdf", size: 9 };
let roots: Root[] = [];

type Drafts = typeof import("./drafts");

/** One page load at the address every local workspace shares: its own modules over the same storage. */
async function openPage(environmentId?: string): Promise<Drafts> {
  window.dispatchEvent(new Event("pagehide"));
  vi.resetModules();
  const drafts = await import("./drafts");
  if (environmentId) drafts.openDraftWorkspace(environmentId);
  return drafts;
}

/** A mounted message box. */
function messageBox(drafts: Drafts, id = ID) {
  let box!: ReturnType<Drafts["useComposerDraft"]>, mode!: ReturnType<Drafts["useComposerChannelMode"]>, failed!: ReturnType<Drafts["useFailedComposerSends"]>;
  function Box() {
    box = drafts.useComposerDraft(id);
    mode = drafts.useComposerChannelMode(id);
    failed = drafts.useFailedComposerSends(id);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  roots.push(root);
  act(() => root.render(createElement(Box)));
  return {
    type: (text: string) => act(() => box[1](text)),
    attach: (next: Attachment[]) => act(() => box[3](next)),
    goal: () => act(() => mode[1]("goal")),
    holds: () => ({ text: box[0], files: box[2].map(({ id: file }) => file), mode: mode[0], failed: failed.map(({ text }) => text) }),
  };
}

const EMPTY = { text: "", files: [], mode: "chat", failed: [] };
const send = (drafts: Drafts, text: string) => ({ draftId: ID, workspace: drafts.draftWorkspace(), revision: drafts.draftRevision(ID), sendId: `send-${text}`, threadId: "main", text, requestText: text, attachments: [] });
const plainKeys = () => Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index)!).filter((key) => /^seira-draft(s|-attachments|-send-ids|-channel-modes)$/.test(key));
let full = false, refused: string | null = null;
/** The page's storage, which refuses writes while `full`, and always to a key that starts with `refused`. */
function fillableStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => { values.delete(key); },
    setItem: (key, value) => {
      if (full || (refused && key.startsWith(refused))) throw new DOMException("full", "QuotaExceededError");
      values.set(key, value);
    },
  };
}
const blockStorage = () => vi.stubGlobal("localStorage", undefined);

/** What the desktop's own preload collects for a company backup from this storage. */
function desktopSnapshot(): unknown {
  const origin = "http://127.0.0.1:48992", handlers = new Map<string, (event: unknown, request: unknown) => void>();
  let state: unknown;
  runInNewContext(readFileSync("electron/preload.cjs", "utf8"), {
    process: { platform: "fixture", argv: [`--seira-local-origin=${origin}`, "--seira-company-desktop=1"] },
    location: { origin }, TextEncoder, localStorage,
    require: () => ({ webUtils: {}, contextBridge: { exposeInMainWorld() {} }, ipcRenderer: {
      on: (channel: string, handler: (event: unknown, request: unknown) => void) => handlers.set(channel, handler),
      send: (_channel: string, value: { clientState?: unknown }) => { state = JSON.parse(JSON.stringify(value.clientState)); },
      invoke: () => Promise.resolve({}),
    } }),
  });
  handlers.get("company-backups:collect-client-state")!({}, { requestId: "11111111-1111-4111-8111-111111111111" });
  return state;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  full = false;
  refused = null;
  vi.stubGlobal("localStorage", fillableStorage());
});
afterEach(() => {
  act(() => { for (const root of roots) root.unmount(); });
  roots = [];
  window.dispatchEvent(new Event("pagehide"));
  vi.unstubAllGlobals();
});

describe("drafts of workspaces that share one address", () => {
  it("shows each draft only in its own workspace, from A to B and back", async () => {
    const first = await openPage(A);
    first.recoverFailedComposerSend(send(first, "for A"));
    first.setDraftAttachments(localStorage, ID, [report]);
    first.setDraftChannelMode(localStorage, ID, "goal");

    const second = await openPage(B);
    expect(messageBox(second).holds()).toEqual(EMPTY);
    expect(second.restoredSendId(ID)).toBeUndefined();
    second.setDraft(localStorage, ID, "for B");

    const back = await openPage(A);
    expect(messageBox(back).holds()).toEqual({ text: "for A", files: ["file-1"], mode: "goal", failed: [] });
    expect(back.restoredSendId(ID)).toBe("send-for A");

    expect(messageBox(await openPage(B)).holds()).toEqual({ ...EMPTY, text: "for B" });
  });

  it.each(["kept", "blocked"])("follows a switch while the page stays open, with storage %s", async (storage) => {
    if (storage === "blocked") blockStorage();
    const drafts = await openPage(A), box = messageBox(drafts);
    box.type("for A");
    box.attach([report]);
    box.goal();
    act(() => { drafts.rememberFailedComposerSend(ID, send(drafts, "unsent in A")); });
    const ofA = box.holds();
    expect(ofA).toEqual({ text: "for A", files: ["file-1"], mode: "goal", failed: ["unsent in A"] });

    act(() => drafts.openDraftWorkspace(B));
    expect(box.holds()).toEqual(EMPTY);
    box.type("for B");
    act(() => drafts.openDraftWorkspace(A));
    expect(box.holds()).toEqual(ofA);
    act(() => drafts.openDraftWorkspace(B));
    expect(box.holds()).toEqual({ ...EMPTY, text: "for B" });
  });

  it("forgets the send id of an edited draft in storage too", async () => {
    const drafts = await openPage(A);
    drafts.recoverFailedComposerSend(send(drafts, "for A"));
    drafts.markDraftEdited(ID);
    expect((await openPage(A)).restoredSendId(ID)).toBeUndefined();
  });

  it("returns a send that fails after the switch to the workspace it was sent from", async () => {
    const drafts = await openPage(A), box = messageBox(drafts), sent = send(drafts, "sent in A");
    act(() => drafts.openDraftWorkspace(B));
    act(() => { drafts.recoverFailedComposerSend(sent); });
    expect(box.holds()).toEqual(EMPTY);
    expect(drafts.restoredSendId(ID)).toBeUndefined();
    act(() => drafts.openDraftWorkspace(A));
    expect(box.holds().text).toBe("sent in A");
    expect(drafts.restoredSendId(ID)).toBe("send-sent in A");
  });

  it("applies work that began before the switch to the workspace it began in", async () => {
    const drafts = await openPage(), box = messageBox(drafts), early = drafts.keepDraftWorkspace(), sent = send(drafts, "sent early");
    act(() => drafts.openDraftWorkspace(A));
    const later = drafts.keepDraftWorkspace();
    act(() => drafts.openDraftWorkspace(B));
    act(() => { early(() => drafts.appendComposerDraft(ID, "one")); later(() => drafts.appendComposerDraft(ID, "two")); });
    act(() => { drafts.recoverFailedComposerSend(sent); });
    expect(box.holds()).toEqual(EMPTY);
    act(() => drafts.openDraftWorkspace(A));
    expect(box.holds()).toMatchObject({ text: "one\n\ntwo", failed: ["sent early"] });
  });

  it("finishes an upload in the workspace it began in", async () => {
    const drafts = await openPage(A), { uploadDraftImage } = await import("./composer-uploads");
    let answer!: (response: Response) => void;
    vi.stubGlobal("fetch", () => new Promise<Response>((resolve) => { answer = resolve; }));
    const upload = uploadDraftImage(ID, new File(["png"], "photo.png", { type: "image/png" }));
    await vi.waitFor(() => expect(answer).toBeDefined());
    drafts.openDraftWorkspace(B);
    answer(new Response(JSON.stringify({ path: "/files/photo.png", mime: "image/png", bytes: 3 })));
    await upload;
    expect(drafts.getDraftAttachments(localStorage, ID)).toEqual([]);
    drafts.openDraftWorkspace(A);
    const [photo] = drafts.getDraftAttachments(localStorage, ID);
    expect(photo).toMatchObject({ kind: "image", path: "/files/photo.png" });
    expect(photo).not.toHaveProperty("uploading", true);
  });

  it("writes text that storage refused under the workspace it was typed in", async () => {
    const drafts = await openPage(A);
    full = true;
    drafts.setDraft(localStorage, ID, "for A");
    drafts.openDraftWorkspace(B);
    full = false;
    expect((await openPage(B)).getDraft(localStorage, ID)).toBe("");
    expect((await openPage(A)).getDraft(localStorage, ID)).toBe("for A");
  });
});

describe("drafts saved without a workspace", () => {
  const seed = () => {
    localStorage.setItem("seira-drafts", JSON.stringify({ [ID]: "old text", "group:team:main": "old room text" }));
    localStorage.setItem("seira-draft-attachments", JSON.stringify({ [ID]: [report] }));
    localStorage.setItem("seira-draft-send-ids", JSON.stringify({ [ID]: { sendId: "old-send", requestText: "old text" } }));
    localStorage.setItem("seira-draft-channel-modes", JSON.stringify({ [ID]: "goal" }));
  };

  it("move once, whole, to the workspace open at the first start", async () => {
    seed();
    const first = await openPage(A);
    expect(messageBox(first).holds()).toEqual({ text: "old text", files: ["file-1"], mode: "goal", failed: [] });
    expect(first.restoredSendId(ID)).toBe("old-send");
    expect(first.restoredRequestText(ID)).toBe("old text");
    expect(first.getDraft(localStorage, "group:team:main")).toBe("old room text");
    expect(plainKeys()).toEqual([]);

    first.setDraft(localStorage, ID, "");
    const second = await openPage(B);
    expect(messageBox(second).holds()).toEqual(EMPTY);
    expect(second.getDraft(localStorage, "group:team:main")).toBe("");
    const back = await openPage(A);
    expect(back.getDraft(localStorage, ID)).toBe("");
    expect(back.getDraft(localStorage, "group:team:main")).toBe("old room text");
  });

  it("join a draft the workspace already has, and the joined text is a new send", async () => {
    (await openPage(A)).setDraft(localStorage, ID, "newer text");
    await openPage();
    seed();
    const drafts = await openPage(A);
    expect(messageBox(drafts).holds()).toMatchObject({ text: "newer text\n\nold text", files: ["file-1"] });
    expect(drafts.restoredSendId(ID)).toBeUndefined();
  });

  it("stay where they are when storage refuses the move, show meanwhile, and move once at the next start", async () => {
    seed();
    full = true;
    expect(messageBox(await openPage(A)).holds()).toMatchObject({ text: "old text", files: ["file-1"], mode: "goal" });
    expect(plainKeys()).toHaveLength(4);
    full = false;
    expect(messageBox(await openPage(A)).holds()).toMatchObject({ text: "old text", files: ["file-1"], mode: "goal" });
    expect(plainKeys()).toEqual([]);
  });

  it("replace a stale send id beside an empty message box, in memory and in storage", async () => {
    localStorage.setItem(`seira-draft-send-ids:${A}`, JSON.stringify({ [ID]: { sendId: "stale", requestText: "sent long ago" } }));
    localStorage.setItem("seira-drafts", JSON.stringify({ [ID]: "brand new text" }));
    const drafts = await openPage(A);
    expect(drafts.getDraft(localStorage, ID)).toBe("brand new text");
    expect(drafts.restoredSendId(ID)).toBeUndefined();
    expect((await openPage(A)).restoredSendId(ID)).toBeUndefined();
  });

  it("clear the send id of the draft they join, in memory and in storage", async () => {
    const before = await openPage(A);
    before.recoverFailedComposerSend(send(before, "text of A"));
    await openPage();
    localStorage.setItem("seira-drafts", JSON.stringify({ [ID]: "old text" }));
    expect((await openPage(A)).restoredSendId(ID)).toBeUndefined();
    const again = await openPage(A);
    expect(again.getDraft(localStorage, ID)).toBe("text of A\n\nold text");
    expect(again.restoredSendId(ID)).toBeUndefined();
  });

  it("clear a send id made for the same text in another mode, and keep the goal", async () => {
    const before = await openPage(A);
    before.recoverFailedComposerSend(send(before, "old text"));
    await openPage();
    localStorage.setItem("seira-drafts", JSON.stringify({ [ID]: "old text" }));
    localStorage.setItem("seira-draft-channel-modes", JSON.stringify({ [ID]: "goal" }));
    const drafts = await openPage(A);
    expect(messageBox(drafts).holds()).toMatchObject({ text: "old text", mode: "goal" });
    expect(drafts.restoredSendId(ID)).toBeUndefined();
  });

  it("do not lend their send id to the same text in another mode", async () => {
    const before = await openPage(A);
    before.setDraft(localStorage, ID, "same");
    before.setDraftChannelMode(localStorage, ID, "goal");
    await openPage();
    localStorage.setItem("seira-drafts", JSON.stringify({ [ID]: "same" }));
    localStorage.setItem("seira-draft-send-ids", JSON.stringify({ [ID]: { sendId: "chat-send", requestText: "same" } }));
    const drafts = await openPage(A);
    expect(messageBox(drafts).holds()).toMatchObject({ text: "same", mode: "goal" });
    expect(drafts.restoredSendId(ID)).toBeUndefined();
  });

  it("leave a draft and its send id alone when they add nothing", async () => {
    const before = await openPage(A);
    before.recoverFailedComposerSend(send(before, "old text"));
    await openPage();
    localStorage.setItem("seira-drafts", JSON.stringify({ [ID]: "old text" }));
    const drafts = await openPage(A);
    expect(drafts.getDraft(localStorage, ID)).toBe("old text");
    expect(drafts.restoredSendId(ID)).toBe("send-old text");
  });

  it.each([["book it", "book it\n\nok"], ["ok\n\nbook it", "ok\n\nbook it"]])("join unless %j already holds the whole text", async (here, joined) => {
    (await openPage(A)).setDraft(localStorage, ID, here);
    await openPage();
    localStorage.setItem("seira-drafts", JSON.stringify({ [ID]: "ok" }));
    expect((await openPage(A)).getDraft(localStorage, ID)).toBe(joined);
  });

  it("keep the goal when they join a chat draft", async () => {
    (await openPage(A)).setDraft(localStorage, ID, "newer text");
    await openPage();
    seed();
    expect(messageBox(await openPage(A)).holds().mode).toBe("goal");
  });

  it("add only the files the draft does not hold, and are a new send beside other files", async () => {
    const other: Attachment = { ...report, id: "file-2", path: "/files/other.pdf" };
    const before = await openPage(A);
    before.setDraftAttachments(localStorage, ID, [other, report]);
    await openPage();
    seed();
    const drafts = await openPage(A);
    expect(messageBox(drafts).holds()).toMatchObject({ text: "old text", files: ["file-2", "file-1"] });
    expect(drafts.restoredSendId(ID)).toBeUndefined();
  });

  it.each(["seira-drafts", "seira-draft-attachments", "seira-draft-send-ids", "seira-draft-channel-modes"])("stay whole while storage refuses the new %s", async (key) => {
    seed();
    refused = `${key}:`;
    await openPage(A);
    for (const plain of plainKeys()) expect(JSON.parse(localStorage.getItem(plain)!)).toHaveProperty([ID]);
    expect(plainKeys()).toHaveLength(4);
    refused = null;
    const drafts = await openPage(A);
    expect(messageBox(drafts).holds()).toEqual({ text: "old text", files: ["file-1"], mode: "goal", failed: [] });
    expect(drafts.restoredSendId(ID)).toBe("old-send");
    expect(plainKeys()).toEqual([]);
  });

  it.each([["sent", ""], ["edited", "changed since"]])("do not come back after a refused move once the draft was %s", async (_, text) => {
    seed();
    full = true;
    const first = await openPage(A);
    full = false;
    if (text) first.markDraftEdited(ID);
    first.setDraft(localStorage, ID, text);
    first.setDraftAttachments(localStorage, ID, []);
    first.setDraftChannelMode(localStorage, ID, "chat");
    const next = await openPage(A);
    expect(messageBox(next).holds()).toEqual({ ...EMPTY, text });
    if (text) expect(next.restoredSendId(ID)).toBeUndefined();
    expect(next.getDraft(localStorage, "group:team:main")).toBe("old room text");
  });

  it("are not doubled after a refused move when typing is all that followed", async () => {
    seed();
    full = true;
    const first = await openPage(A);
    full = false;
    first.setDraft(localStorage, ID, "changed since");
    expect(messageBox(await openPage(A)).holds()).toMatchObject({ text: "changed since", files: ["file-1"], mode: "goal" });
  });

  it("are left to the tab that settled them, except for what this tab typed since", async () => {
    seed();
    full = true;
    const first = await openPage(A), second = await openPage(A);
    second.setDraft(localStorage, "group:team:main", "typed in the second tab");
    full = false;
    first.setDraft(localStorage, ID, "");
    first.setDraftAttachments(localStorage, ID, []);
    first.setDraftChannelMode(localStorage, ID, "chat");
    window.dispatchEvent(new Event("pagehide"));
    expect(plainKeys()).toEqual([]);
    const next = await openPage(A);
    expect(messageBox(next).holds()).toEqual(EMPTY);
    expect(next.getDraft(localStorage, "group:team:main")).toBe("typed in the second tab");
  });

  it("are taken again, and shown, when another tab changed them after a refused move", async () => {
    seed();
    full = true;
    const drafts = await openPage(A), box = messageBox(drafts);
    full = false;
    localStorage.setItem("seira-drafts", JSON.stringify({ [ID]: "from another tab" }));
    act(() => { window.dispatchEvent(new Event("pagehide")); });
    expect(box.holds().text).toBe("old text\n\nfrom another tab");
    expect(plainKeys()).toEqual([]);
    expect((await openPage(A)).getDraft(localStorage, ID)).toBe("old text\n\nfrom another tab");
  });

  it("are read once per save, not for each draft or key press", async () => {
    localStorage.setItem("seira-drafts", JSON.stringify(Object.fromEntries(Array.from({ length: 20 }, (_, at) => [`bot:${at}:main`, "old"]))));
    full = true;
    const drafts = await openPage(A), getItem = vi.spyOn(localStorage, "getItem");
    for (let key = 0; key < 5; key += 1) drafts.markDraftEdited(ID);
    expect(getItem.mock.calls.filter(([key]) => !key.includes("send-ids"))).toEqual([]);
    getItem.mockClear();
    drafts.setDraft(localStorage, ID, "typed");
    window.dispatchEvent(new Event("pagehide"));
    expect(getItem.mock.calls.length).toBeLessThan(12);
  });

  it("stay while what they became is only in memory, also when another draft is saved", async () => {
    seed();
    refused = "seira-drafts:";
    const first = await openPage(A);
    first.setDraft(localStorage, ID, "changed since");
    first.setDraftChannelMode(localStorage, "group:team:main", "goal");
    window.dispatchEvent(new Event("pagehide"));
    expect(JSON.parse(localStorage.getItem("seira-drafts")!)).toEqual({ [ID]: "old text", "group:team:main": "old room text" });
  });

  it("stay in storage when they cannot be read", async () => {
    localStorage.setItem("seira-drafts", "{broken");
    await openPage(A);
    expect(localStorage.getItem("seira-drafts")).toBe("{broken");
  });
});

describe("a backup of the open workspace", () => {
  it.each(["page", "desktop"])("finds the drafts under the marker that opening a workspace writes, from the %s", async (from) => {
    (await openPage(B)).setDraft(localStorage, ID, "for B");
    const drafts = await openPage(A);
    drafts.setDraft(localStorage, ID, "for A");
    window.dispatchEvent(new Event("pagehide"));
    localStorage.setItem("seira-draft-send-ids", "kept plain");
    const state = from === "page" ? (await import("./workspace-backup-client")).collectWorkspaceClientState(localStorage) : desktopSnapshot();
    expect(state).toEqual({ "seira-drafts": JSON.stringify({ [ID]: "for A" }), "seira-draft-send-ids": "kept plain" });
  });
});

describe("the message box while the server answers", () => {
  it.each(["kept", "blocked"])("keeps what was typed before the workspace was known, with storage %s", async (storage) => {
    if (storage === "blocked") blockStorage();
    const drafts = await openPage(), box = messageBox(drafts);
    box.type("typed early");
    box.attach([report]);
    box.goal();
    act(() => { drafts.rememberFailedComposerSend(ID, send(drafts, "failed early")); });
    const typed = box.holds();
    act(() => drafts.openDraftWorkspace(A));
    expect(box.holds()).toEqual(typed);
    act(() => drafts.openDraftWorkspace(B));
    expect(box.holds()).toEqual(EMPTY);
    act(() => drafts.openDraftWorkspace(A));
    expect(box.holds()).toEqual(typed);
  });

  it("is untouched when live data names the workspace that is already open", async () => {
    const drafts = await openPage(A), box = messageBox(drafts);
    box.type("half a thou");
    const revision = drafts.draftRevision(ID);
    act(() => drafts.openDraftWorkspace(A));
    expect(box.holds().text).toBe("half a thou");
    expect(drafts.draftRevision(ID)).toBe(revision);
  });
});
