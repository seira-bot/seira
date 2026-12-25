// @vitest-environment happy-dom
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import en from "@/locales/en.json";
import { closePage, describePage, leavePageOut, openPage, takePage } from "@/lib/open-page";
import { forgetKeptPagesForTest } from "@/lib/page-kept";
import type { Message } from "@/state/store";

const undone: string[] = [];
let answer: () => Promise<unknown> = async () => ({});
class ApiError extends Error { constructor(message: string, readonly status: number, readonly body: object) { super(message); } }
vi.mock("@/state/api", () => ({ ApiError, api: (url: string) => { undone.push(url); return answer(); } }));
const store: { bots: unknown[]; groups: unknown[] } = { bots: [], groups: [] };
vi.mock("@/state/store-select", () => ({ useStoreSelector: (pick: (state: typeof store) => unknown) => pick(store) }));
vi.mock("../Avatar", () => ({ BotAvatar: () => null }));
const { usePageChanges } = await import("./use-page-changes");
const { PageChangeBar } = await import("./PageChangeBar");
const { OpenPageChip } = await import("./OpenPageChip");

const card = (id: string, seq: number, extra: object = {}) => ({ id, documentCard: { documentId: "d1", title: "Brief", seq, added: 1, changed: 1, removed: 0, writeId: `w${seq}`, ...extra } }) as unknown as Message;
let host: HTMLDivElement, root: Root, since = 0;
function Page({ seq }: { seq: number }) {
  const body = useRef<HTMLDivElement>(null);
  const changes = usePageChanges("t1", "document", "d1", seq);
  since = changes.since;
  return createElement("div", { ref: body }, createElement(PageChangeBar, { changes, body, canUndo: true }));
}
const show = (seq: number, messages: Message[]) => act(async () => {
  store.bots = [{ id: "b", name: "Archy", threadId: "t1", messages }];
  root.render(createElement(Page, { seq }));
});
const bar = () => host.querySelector("[data-page-changes]");
const click = (name: string) => act(async () => { [...host.querySelectorAll("button")].find((one) => one.textContent === name)!.click(); });

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  forgetKeptPagesForTest();
  undone.length = 0;
  answer = async () => ({});
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

describe("what a bot changed on the open page", () => {
  it("asks only about what came after the page was first opened, and stays quiet once kept", async () => {
    await show(4, [card("m1", 4)]);
    expect(bar()).toBeNull();
    await show(6, [card("m1", 4), card("m2", 6)]);
    expect(bar()!.textContent).toContain("Archy changed 2 places");
    expect(since).toBe(4);
    await click(en["page.change.keep"]);
    expect(bar()).toBeNull();
    expect(since).toBe(6);
    forgetKeptPagesForTest();
    await show(6, [card("m1", 4), card("m2", 6)]);
    expect(bar()).toBeNull();
  });

  it("counts only what is new when a change joins a card that was kept, and leaves its kept part alone", async () => {
    await show(1, []);
    await show(3, [card("m2", 3)]);
    await click(en["page.change.keep"]);
    await show(4, [card("m2", 4, { added: 2 })]);
    expect(bar()!.textContent).toContain("changed 1 place");
    expect(bar()!.textContent).not.toContain(en["page.undo"]);
  });

  it("takes all of them back, newest first, and leaves out what is already undone", async () => {
    await show(1, []);
    await show(7, [card("m2", 3), card("m3", 5, { undone: { restored: 2, skipped: 0 } }), card("m4", 7)]);
    expect(bar()!.textContent).toContain("4 places");
    await click(en["page.undo"]);
    expect(undone).toEqual(["/api/documents/writes/w7/undo", "/api/documents/writes/w3/undo"]);
  });

  it("says so when some places stayed, until the person closes it", async () => {
    answer = async () => ({ restored: 1, skipped: 1 });
    await show(1, []);
    await show(3, [card("m2", 3)]);
    await click(en["page.undo"]);
    await show(4, [card("m2", 3, { undone: { restored: 1, skipped: 1 } })]);
    expect(bar()!.textContent).toContain(en["page.change.stayed"].replace("{bot}", "Archy"));
    await click(en["common.ok"]);
    expect(bar()).toBeNull();
  });

  it("goes on when another window already undid a change", async () => {
    answer = async () => { if (undone.length === 1) throw new ApiError("gone", 409, { code: "already_undone" }); return {}; };
    await show(1, []);
    await show(5, [card("m2", 3), card("m3", 5)]);
    await click(en["page.undo"]);
    expect(undone).toHaveLength(2);
    expect(bar()!.textContent).not.toContain(en["page.change.undoFailed"]);
  });

  it("says so when it can't be undone, and offers no Undo without a way back", async () => {
    answer = async () => { throw new Error("offline"); };
    await show(1, []);
    await show(3, [card("m2", 3)]);
    await click(en["page.undo"]);
    expect(bar()!.textContent).toContain(en["page.change.undoFailed"]);
    await show(4, [card("m2", 3), card("m5", 4, { writeId: undefined })]);
    expect(bar()!.textContent).not.toContain(en["page.undo"]);
  });
});

describe("the open page in the message box", () => {
  it("forgets the page before, and that it was left out, once another one opens", async () => {
    openPage("t2", { document: { documentId: "d1", seq: 1 } });
    describePage("t2", { kind: "document", title: "Brief" });
    leavePageOut("t2");
    const next = { appId: "m9", rev: 0 };
    openPage("t2", next);
    await act(async () => root.render(createElement(OpenPageChip, { threadId: "t2" })));
    expect(host.textContent).toBe("");
    expect(takePage("t2")).toEqual(next);
  });

  it("names the page or the selection, and can be left out of one message", async () => {
    const page = { document: { documentId: "d1", seq: 1 } };
    openPage("t1", page);
    describePage("t1", { kind: "document", title: "Brief" });
    await act(async () => root.render(createElement(OpenPageChip, { threadId: "t1" })));
    expect(host.textContent).toBe("Brief");
    await act(async () => describePage("t1", { kind: "document", title: "Brief", selection: "2 items selected" }));
    expect(host.textContent).toBe("2 items selected");
    await act(async () => leavePageOut("t1"));
    expect(host.textContent).toBe("");
    await act(async () => { expect(takePage("t1")).toBeUndefined(); });
    expect(takePage("t1")).toEqual(page);
    expect(host.textContent).toBe("2 items selected");
    await act(async () => closePage("t1", "d1"));
    expect(host.textContent).toBe("");
  });
});
