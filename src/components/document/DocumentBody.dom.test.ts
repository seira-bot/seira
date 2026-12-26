// @vitest-environment happy-dom
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TextSelection } from "prosemirror-state";
import { DOCUMENT_SAVE_KEY_PATTERN, type DocumentBlock, type DocumentOp, type DocumentState } from "../../../shared/document";

const writes: { seq: number; ops: DocumentOp[] }[] = [], keys: unknown[] = [];
let current: DocumentState;
vi.mock("@/state/documents", () => ({
  writeDocument: async (_id: string, seq: number, ops: DocumentOp[], _title?: string, key?: string) => { writes.push({ seq, ops }); keys.push(key); return { doc: current, added: [], refused: null }; },
  readDocument: async () => current,
}));
vi.mock("../ChatMarkdown", () => ({ ChatMarkdown: ({ text }: { text: string }) => `formula ${text}` }));

const { DocumentBody } = await import("./DocumentBody");
const { DocumentLink, linkAddress } = await import("./DocumentLink");
const { useDocumentEditor } = await import("./use-document-editor");

const by = { kind: "person", id: "p" } as const;
const block = (id: string, seq: number, rest: Partial<DocumentBlock>): DocumentBlock => ({ id, seq, by, type: "paragraph", ...rest });
let host: HTMLDivElement;
let root: Root;
let editor: ReturnType<typeof useDocumentEditor>;
let selected: string[][];

function Harness({ canWrite, since }: { canWrite: boolean; since?: number }) {
  const [doc, setDoc] = useState(current);
  editor = useDocumentEditor(doc, setDoc);
  return createElement(DocumentBody, { doc, editor, canWrite, ...(since === undefined ? {} : { since }), onSelection: (ids: string[]) => { selected.push(ids); } });
}
const show = (props: { canWrite: boolean; since?: number }) => act(async () => root.render(createElement(Harness, props)));
const all = (query: string) => [...host.querySelectorAll<HTMLElement>(query)];

beforeEach(() => {
  writes.length = 0; keys.length = 0; selected = [];
  current = { id: "doc_0000000000000001", threadId: "t", title: "Brief", seq: 7, blockCount: 4, createdBy: by, createdAt: 0, updatedAt: 0, blocks: [
    block("b1", 1, { text: "**Goal** [site](https://seira.bot) [bad](javascript:alert(1)) $a^2$" }),
    block("b2", 6, { type: "numbered", text: "by a bot", by: { kind: "bot", id: "mira" } }),
    block("b3", 2, { type: "todo", text: "call", checked: false }),
    block("b4", 2, { type: "table", rows: [["A"], ["1"]] }),
  ] };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe("the page of a document", () => {
  it("shows formatted text, safe links only, numbers, and each block's id", async () => {
    await show({ canWrite: false });
    expect(all("[data-document-block]").map((one) => one.dataset.documentBlock)).toEqual(["b1", "b2", "b3", "b4"]);
    expect(host.querySelector("strong")!.textContent).toBe("Goal");
    expect(all("a").map((one) => one.getAttribute("href"))).toEqual(["https://seira.bot"]);
    expect(host.querySelector(".doc-raw")!.textContent).toBe("formula $a^2$");
    expect(host.querySelector<HTMLElement>("[data-block-type=numbered]")!.dataset.number).toBe("1.");
    expect(host.querySelector("td")!.getAttribute("role")).toBe("columnheader");
  });

  it("gives someone who may only read no tools and no working boxes", async () => {
    await show({ canWrite: false });
    expect(host.querySelector("[data-document-tools]")).toBeNull();
    expect(host.querySelector("[data-document-handles]")).toBeNull();
    expect(host.querySelector(".doc-surface")!.getAttribute("contenteditable")).toBe("false");
    act(() => host.querySelector<HTMLElement>("[role=checkbox]")!.click());
    expect(host.querySelector("[role=checkbox]")!.getAttribute("aria-checked")).toBe("false");
  });

  it("ticks a to-do, and undoes it", async () => {
    await show({ canWrite: true });
    act(() => host.querySelector<HTMLElement>("[role=checkbox]")!.click());
    expect(host.querySelector("[role=checkbox]")!.getAttribute("aria-checked")).toBe("true");
    expect(editor.canUndo).toBe(true);
    await act(async () => { await editor.flush(); });
    expect(writes).toEqual([{ seq: 7, ops: [{ op: "update", id: "b3", set: { checked: true } }] }]);
    expect(keys).toEqual([expect.stringMatching(DOCUMENT_SAVE_KEY_PATTERN)]);
    act(() => editor.undo());
    expect(host.querySelector("[role=checkbox]")!.getAttribute("aria-checked")).toBe("false");
    expect([editor.canUndo, editor.canRedo]).toEqual([false, true]);
  });

  it("marks what a bot changed since a change, and tells which saved blocks are selected, not where the cursor is", async () => {
    await show({ canWrite: true, since: 5 });
    expect(all("[data-changed]").map((one) => one.dataset.documentBlock)).toEqual(["b2"]);
    await show({ canWrite: true, since: 6 });
    expect(all("[data-changed]")).toHaveLength(0);
    expect(selected.at(-1)).toEqual([]);
    const { session } = editor, { doc } = session!.state;
    act(() => session!.dispatch(session!.state.tr.setSelection(TextSelection.create(doc, 1, doc.child(0).nodeSize + 3))));
    expect(selected.at(-1)).toEqual(["b1", "b2"]);
  });

  describe("when someone else changed the block that the person was writing in", () => {
    const kept = () => all("[data-document-kept]"), first = () => host.querySelector<HTMLElement>("[data-document-block]")!;
    const press = (name: string) => act(async () => { [...kept()[0]!.querySelectorAll("button")].find((one) => one.textContent === name)!.click(); });
    const theirs = async (text: string) => {
      current = { ...current, seq: current.seq + 1, blocks: current.blocks.map((one) => (one.id === "b1" ? { ...one, text, seq: current.seq + 1 } : one)) };
      await act(async () => editor.session!.receive(current));
    };
    beforeEach(async () => {
      current = { ...current, id: `doc_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`, blocks: [block("b1", 1, { text: "**Goal**" }), block("b2", 1, { text: "end" })] };
      await show({ canWrite: true });
      act(() => editor.session!.dispatch(editor.session!.state.tr.insertText(" mine", 5)));
      await theirs("Goal theirs");
    });

    it("shows both versions, also after a third change", async () => {
      expect(first().textContent).toBe("Goal theirs");
      expect(kept().map((one) => one.querySelector(".doc-surface")!.innerHTML)).toEqual([expect.stringContaining("<strong>Goal mine</strong>")]);
      expect(first().nextElementSibling!.contains(kept()[0]!)).toBe(true);
      await theirs("Goal theirs again");
      expect([first().textContent, kept().length]).toEqual(["Goal theirs again", 1]);
      expect(all("[data-document-block]")).toHaveLength(2);
    });

    it("puts the person's own back, and Undo brings the newer one", async () => {
      await press("Put back");
      expect([first().textContent, kept().length]).toEqual(["Goal mine", 0]);
      act(() => editor.undo());
      expect(first().textContent).toBe("Goal theirs");
    });

    it("copies the words and leaves them there, and lets them go on Dismiss", async () => {
      const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
      await press("Copy");
      expect(writeText).toHaveBeenCalledExactlyOnceWith("Goal mine");
      expect(kept()[0]!.textContent).toContain("Copied");
      await press("Dismiss");
      expect([first().textContent, kept().length, editor.note]).toEqual(["Goal theirs", 0, null]);
    });

    it("keeps them while the document is closed, and only to copy for someone who can't write any more", async () => {
      act(() => root.render(null));
      await show({ canWrite: false });
      expect([...kept()[0]!.querySelectorAll("button")].map((one) => one.textContent)).toEqual(["Copy", "Dismiss"]);
    });
  });

  it("offers to open only a web or mail link", () => {
    const opens = (href: string) => {
      act(() => root.render(createElement(DocumentLink, { href, editing: false, onEdit() {}, onSave() {}, onClose() {} })));
      return host.querySelectorAll("a").length;
    };
    expect(["https://seira.bot", "javascript:alert(1)", "/settings"].map(opens)).toEqual([1, 0, 0]);
  });

  it("completes a typed address, and takes only web and mail ones", () => {
    expect(["seira.bot/docs", "a@b.co", "https://x.y", "localhost:5173"].map(linkAddress)).toEqual(["https://seira.bot/docs", "mailto:a@b.co", "https://x.y", "https://localhost:5173"]);
    expect(["javascript:alert(1)", "data:text/html,x", "file:///etc", "two words", "word", ""].map(linkAddress)).toEqual([null, null, null, null, null, null]);
  });
});
