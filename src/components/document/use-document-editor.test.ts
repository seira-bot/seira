// @vitest-environment happy-dom
import { act, createElement, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DocumentBlock, DocumentOp, DocumentState } from "../../../shared/document";

const writes: { seq: number; ops: unknown[]; title?: string }[] = [];
let answer: (doc: DocumentState) => Promise<unknown>;
vi.mock("@/state/documents", () => ({
  writeDocument: async (_id: string, seq: number, ops: unknown[], title?: string) => {
    writes.push({ seq, ops, ...(title === undefined ? {} : { title }) });
    return answer(current);
  },
}));
vi.mock("@/lib/i18n", () => ({ t: (key: string) => key }));
vi.mock("../ChatMarkdown", () => ({ ChatMarkdown: ({ text }: { text: string }) => text }));

const { useDocumentEditor } = await import("./use-document-editor");
const { DocumentBody } = await import("./DocumentBody");
const { splitOps } = await import("./document-keys");

const by = { kind: "person", id: "p" } as const;
const bot = { kind: "bot", id: "mira" } as const;
const block = (id: string, seq: number, rest: Partial<DocumentBlock>): DocumentBlock => ({ id, seq, by, type: "paragraph", ...rest });
let current: DocumentState;
let editor: ReturnType<typeof useDocumentEditor>;
let host: HTMLDivElement;
let root: Root;

function Harness({ doc: given, body }: { doc: DocumentState; body?: boolean }) {
  const [doc, setDoc] = useState(given);
  useEffect(() => setDoc(given), [given]);
  editor = useDocumentEditor(doc, (next) => { current = next; setDoc(next); });
  return body ? createElement(DocumentBody, { doc, editor, canWrite: true }) : null;
}
const show = (body = false) => act(async () => root.render(createElement(Harness, { doc: current, body })));

beforeEach(() => {
  vi.useFakeTimers();
  writes.length = 0;
  current = { id: "doc_0000000000000001", threadId: "t", title: "Brief", seq: 3, blockCount: 1, createdBy: by, createdAt: 0, updatedAt: 0,
    blocks: [block("b1", 1, { text: "hello world" })] };
  answer = async (doc) => ({ doc, added: [], refused: null });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); });

describe("the document editor", () => {
  it("keeps the whole text when a split at the caret can't be saved", async () => {
    await show();
    act(() => editor.type("b1", "hello brave world"));
    answer = async () => { throw new Error("offline"); };
    const split = splitOps(current.blocks[0]!, "hello brave world", 6);
    await act(async () => { await editor.change(split.ops).saved; });
    expect(writes[0]!.ops).toEqual([
      { op: "update", id: "b1", set: { text: "hello brave world" } },
      { op: "update", id: "b1", set: { text: "hello " } },
      { op: "insert", after: "b1", block: { type: "paragraph", text: "brave world" } },
    ]);
    expect(editor.text(current.blocks[0]!)).toBe("hello brave world");
    expect(editor.note).toBe("failed");
  });

  it("renames from the seq the person began typing at, not the newest", async () => {
    await show();
    await act(async () => { await editor.rename("New title", 1); });
    expect(writes).toEqual([{ seq: 1, ops: [], title: "New title" }]);
  });

  it("sends typing left after a refusal again, from the newer document", async () => {
    current = { ...current, blocks: [block("b1", 1, { text: "one" }), block("b2", 1, { text: "two" })] };
    await show();
    act(() => { editor.type("b1", "one!"); editor.type("b2", "two!"); });
    answer = async (doc) => {
      const newer = { ...doc, seq: 4, blocks: [block("b1", 4, { text: "one, by Mira", by: bot }), doc.blocks[1]!] };
      return { doc: newer, added: [], refused: [{ id: "b1", code: "document_changed" }] };
    };
    await act(async () => { await editor.flush(); });
    expect(editor.note).toBe("conflict");
    answer = async (doc) => ({ doc, added: [], refused: null });
    await act(async () => { vi.advanceTimersByTime(700); await Promise.resolve(); });
    expect(writes.at(-1)).toEqual({ seq: 4, ops: [{ op: "update", id: "b2", set: { text: "two!" } }] });
  });

  it("doesn't send the same typing again when a batch of only typing is refused as a whole", async () => {
    await show();
    act(() => editor.type("b1", "x".repeat(50)));
    answer = async (doc) => ({ doc, added: [], refused: [{ code: "too_big" }] });
    await act(async () => { await editor.flush(); });
    expect(editor.note).toBe("refused");
    await act(async () => { vi.advanceTimersByTime(5_000); await Promise.resolve(); });
    expect(writes).toHaveLength(1);
    act(() => editor.type("b1", "short"));
    await act(async () => { vi.advanceTimersByTime(700); await Promise.resolve(); });
    expect(writes).toHaveLength(2);
  });

  it("saves a table with the seq it had when the person began to change it", async () => {
    current = { ...current, blocks: [block("b1", 2, { type: "table", rows: [["Name", "Role"], ["Ada", ""]] })] };
    await show(true);
    const cell = host.querySelector<HTMLInputElement>('input[aria-label="document.table.cell"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => { setter.call(cell, "Who"); cell.dispatchEvent(new Event("input", { bubbles: true })); });
    // A bot changes the table while the person types.
    current = { ...current, seq: 5, blocks: [block("b1", 5, { type: "table", by: bot, rows: [["Name", "Team"], ["Ada", "Ops"]] })] };
    await show(true);
    await act(async () => { cell.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
    expect(writes.at(-1)!.ops).toEqual([{ op: "update", id: "b1", seen: 2, set: { rows: [["Who", "Role"], ["Ada", ""]] } }]);
  });

  describe("while the server has not answered yet", () => {
    // Answers like the server: applies the ops, and gives each new block an id of its own.
    let release: (() => void)[] = [];
    let nextId = 10;
    const applied = (doc: DocumentState, ops: DocumentOp[]) => {
      const added: string[] = [];
      const last = new Map<unknown, string>();
      let blocks = doc.blocks;
      const seq = doc.seq + 1;
      for (const op of ops) {
        if (op.op === "insert") {
          const id = `b${nextId++}`;
          added.push(id);
          const at = blocks.findIndex((one) => one.id === (last.get(op.after) ?? op.after));
          if (at < 0) throw new Error(`no block ${String(op.after)}`);
          last.set(op.after, id);
          blocks = [...blocks.slice(0, at + 1), { ...op.block, id, seq, by }, ...blocks.slice(at + 1)];
        } else {
          if (!blocks.some((one) => one.id === op.id)) throw new Error(`no block ${op.id}`);
          blocks = op.op === "delete" ? blocks.filter((one) => one.id !== op.id)
            : blocks.map((one) => (one.id === op.id && op.op === "update" ? { ...one, ...op.set, seq } : one));
        }
      }
      return { doc: { ...doc, seq, blocks }, added, refused: null };
    };
    const slow = (result?: (doc: DocumentState) => unknown) => {
      answer = (doc) => {
        const ops = writes.at(-1)!.ops as DocumentOp[];
        return new Promise((resolve, reject) => release.push(() => {
          try { resolve(result ? result(doc) : applied(doc, ops)); } catch (error) { reject(error as Error); }
        }));
      };
    };
    const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); release.shift()?.(); await vi.advanceTimersByTimeAsync(0); });
    const field = () => host.querySelector("textarea")!;
    const key = (name: string) => act(() => { field().dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });
    const setter = () => Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    const type = (text: string) => {
      for (const letter of text) act(() => {
        const at = field().selectionStart;
        setter().call(field(), field().value.slice(0, at) + letter + field().value.slice(at));
        field().setSelectionRange(at + 1, at + 1);
        field().dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    const lines = () => current.blocks.map((one) => [one.type, one.text]);
    const open = async (text: string) => {
      current = { ...current, blocks: [block("b1", 1, { text })] };
      await show(true);
      act(() => { host.querySelector<HTMLElement>("[data-block-text]")!.click(); });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    };
    beforeEach(() => { release = []; nextId = 10; slow(); });

    it("puts letters typed after Enter in the new block", async () => {
      await open("");
      type("# Launch plan");
      key("Enter");
      type("Second line");
      key("Enter");
      type("Third");
      for (let i = 0; i < 3; i++) await settle();
      await act(async () => { await vi.advanceTimersByTimeAsync(700); });
      await settle();
      expect(lines()).toEqual([["heading", "Launch plan"], ["paragraph", "Second line"], ["paragraph", "Third"]]);
      expect(field().value).toBe("Third");
      expect(document.activeElement).toBe(field());
    });

    it("keeps one copy of a new block when news of the change comes before the answer", async () => {
      await open("one");
      key("Enter");
      type("two");
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const early = applied(current, writes.at(-1)!.ops as DocumentOp[]).doc;
      nextId = 10;
      const before = current;
      current = early;
      await show(true);
      expect(host.querySelectorAll("[data-document-block]")).toHaveLength(2);
      current = before;
      await settle();
      expect(host.querySelectorAll("[data-document-block]")).toHaveLength(2);
      expect(field().value).toBe("two");
    });

    it("keeps the typing in the block before when the new block can't be saved", async () => {
      slow(() => { throw new Error("offline"); });
      await open("one");
      key("Enter");
      type("two");
      await settle();
      expect(editor.note).toBe("failed");
      expect(host.querySelectorAll("[data-document-block]")).toHaveLength(1);
      expect(field().value).toBe("one\ntwo");
      slow();
      type("!");
      await act(async () => { await vi.advanceTimersByTimeAsync(700); });
      await settle();
      expect(lines()).toEqual([["paragraph", "one\ntwo!"]]);
    });

    it("sends the typing again after a refusal, on the newer document", async () => {
      await open("one");
      slow((doc) => ({ doc: { ...doc, seq: 9 }, added: [], refused: [{ code: "too_big" }] }));
      key("Enter");
      type("two");
      await settle();
      expect(editor.note).toBe("refused");
      slow();
      await act(async () => { await vi.advanceTimersByTimeAsync(700); });
      await settle();
      expect(writes.at(-1)!.seq).toBe(9);
      expect(lines()).toEqual([["paragraph", "one\ntwo"]]);
    });

    it("makes new blocks again when someone else changed the block before them", async () => {
      await open("one");
      const theirs = () => ({ doc: { ...current, seq: 9, blocks: [block("b1", 9, { text: "one, by Mira", by: bot })] }, added: [], refused: [{ id: "b1", code: "document_changed" }] });
      slow(theirs);
      type("!");
      key("Enter");
      type("a whole new paragraph");
      key("Enter");
      type("and one more");
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      slow();
      await settle();
      expect(editor.note).toBe("conflict");
      expect(field().value).toBe("and one more");
      type(".");
      await settle();
      await act(async () => { await vi.advanceTimersByTimeAsync(700); });
      await settle();
      expect(lines()).toEqual([["paragraph", "one, by Mira"], ["paragraph", "a whole new paragraph"], ["paragraph", "and one more."]]);
    });

    it("keeps the text of blocks made again when that write fails too", async () => {
      await open("one");
      slow(() => ({ doc: { ...current, seq: 9, blocks: [block("b1", 9, { text: "theirs", by: bot })] }, added: [], refused: [{ id: "b1", code: "document_changed" }] }));
      type("!");
      key("Enter");
      type("a whole new paragraph");
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      slow(() => { throw new Error("offline"); });
      await settle();
      await settle();
      expect(editor.note).toBe("failed");
      expect(field().value).toBe("theirs\na whole new paragraph");
      slow();
      type("!");
      await act(async () => { await vi.advanceTimersByTimeAsync(700); });
      await settle();
      expect(lines()).toEqual([["paragraph", "theirs\na whole new paragraph!"]]);
    });

    it("keeps the base of typing that a refused write did not carry", async () => {
      current = { ...current, blocks: [block("b1", 1, { text: "one" }), block("b5", 1, { text: "five" })] };
      await show();
      slow((doc) => ({
        doc: { ...doc, seq: 9, blocks: [block("b1", 8, { text: "theirs", by: bot }), block("b5", 9, { text: "five, by Mira", by: bot })] },
        added: [], refused: [{ id: "b1", code: "document_changed" }],
      }));
      act(() => { void editor.change([{ op: "update", id: "b1", set: { type: "quote" } }]); });
      act(() => editor.type("b5", "five mine"));
      await settle();
      await act(async () => { await vi.advanceTimersByTimeAsync(700); });
      expect(writes.at(-1)).toEqual({ seq: 3, ops: [{ op: "update", id: "b5", set: { text: "five mine" } }] });
    });

    it("joins a new block back before the server knows it", async () => {
      await open("one");
      key("Enter");
      type("two");
      act(() => { field().setSelectionRange(0, 0); });
      key("Backspace");
      expect(field().value).toBe("onetwo");
      expect(field().selectionStart).toBe(3);
      await settle();
      await settle();
      expect(lines()).toEqual([["paragraph", "onetwo"]]);
    });
  });
});
