// @vitest-environment happy-dom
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
let full = false;
/** The page's storage, which refuses writes while `full`. */
function fillableStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => { values.delete(key); },
    setItem: (key, value) => {
      if (full) throw new DOMException("full", "QuotaExceededError");
      values.set(key, value);
    },
  };
}
const blockStorage = () => vi.stubGlobal("localStorage", undefined);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  full = false;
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

  it("stay in storage when they cannot be read", async () => {
    localStorage.setItem("seira-drafts", "{broken");
    await openPage(A);
    expect(localStorage.getItem("seira-drafts")).toBe("{broken");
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
