// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import type { Message } from "@/state/store";

const f = vi.hoisted(() => ({ opened: vi.fn(), calls: [] as Array<{ path: string; method?: string }>, fail: false, restored: { restored: 2, skipped: 1 } }));
vi.mock("@/state/api", async (original) => ({
  ...await original<typeof import("@/state/api")>(),
  api: vi.fn(async (path: string, init?: { method?: string }) => {
    f.calls.push({ path, method: init?.method });
    if (f.fail) throw new Error("no");
    return f.restored;
  }),
}));

vi.mock("@/lib/document-open", async (original) => ({ ...await original<typeof import("@/lib/document-open")>(), openDocument: f.opened }));

const { RichMessageRow } = await import("../RichMessageRow");

const CARD = { documentId: "doc_1", title: "Launch plan", seq: 7, writeId: "dw_1", added: 3, changed: 2, removed: 0 };
const message = (card: Record<string, unknown> = {}) => ({ id: "m1", role: "bot", kind: "text", text: "Updated the document.", documentCard: { ...CARD, ...card } }) as unknown as Message;

let host: HTMLDivElement;
let root: Root;
const q = (selector: string) => host.querySelector<HTMLElement>(selector);
const button = (name: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find((one) => one.textContent === name);
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const render = async (message_: Message, room = false) => {
  await act(async () => { root.render(createElement(RichMessageRow, { botId: "kiwi", botName: "Kiwi", threadId: "t-kiwi", message: message_, room })); });
  await settle();
};

beforeEach(() => {
  setLocale("en");
  f.calls = []; f.fail = false;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("DocumentCard", () => {
  it("shows the title and the counts in words, with Open and Undo", async () => {
    await render(message());
    expect(q("[data-document-card='doc_1']")!.textContent).toBe("Launch plan3 added, 2 changedOpenUndo");
    await act(async () => { button("Open")!.click(); });
    expect(f.opened).toHaveBeenCalledExactlyOnceWith("t-kiwi", "doc_1");
  });

  it("undoes in one request with no dialog and says what came back and what stays", async () => {
    await render(message());
    await act(async () => { button("Undo")!.click(); });
    await settle();
    expect(f.calls).toEqual([{ path: "/api/documents/writes/dw_1/undo", method: "POST" }]);
    expect(document.querySelector("[role=dialog], [role=alertdialog]")).toBeNull();
    expect(q("[role=status]")!.textContent).toBe("Restored 2. 1 changed since, so they stay.");
    expect(button("Undo")).toBeUndefined();
  });

  it("shows the outcome of an undo that the server already recorded, with no Undo button", async () => {
    await render(message({ undone: { restored: 3, skipped: 0 } }));
    expect(q("[role=status]")!.textContent).toBe("Restored 3.");
    expect(button("Undo")).toBeUndefined();
  });

  it("says so in plain words when the undo fails, and keeps the button", async () => {
    f.fail = true;
    await render(message());
    await act(async () => { button("Undo")!.click(); });
    await settle();
    expect(q("[role=alert]")!.textContent).toBe("Couldn't undo this change.");
    expect(button("Undo")!.disabled).toBe(false);
  });

  it.each([["a new document", { writeId: undefined, added: 0, changed: 0 }], ["a card from before Undo", { writeId: undefined }]])("gives %s Open but no Undo", async (_name, card) => {
    await render(message(card));
    expect(button("Undo")).toBeUndefined();
    expect(button("Open")).toBeDefined();
  });

  it("gives a room's view-only card no Undo", async () => {
    await render(message(), true);
    expect(button("Undo")).toBeUndefined();
    expect(button("Open")).toBeDefined();
  });
});
