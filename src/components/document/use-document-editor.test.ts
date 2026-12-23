// @vitest-environment happy-dom
import { act, createElement, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DocumentBlock, DocumentState } from "../../../shared/document";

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
    await act(async () => { await editor.change(split.ops); });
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
});
