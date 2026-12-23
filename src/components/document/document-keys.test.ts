import { describe, expect, it } from "vitest";

import type { DocumentBlock } from "../../../shared/document";
import { listNumbers, shortcut, splitOps } from "./document-keys";

const by = { kind: "person", id: "p" } as const;
const block = (id: string, rest: Partial<DocumentBlock>): DocumentBlock => ({ id, seq: 1, by, type: "paragraph", ...rest });

describe("typing in a document", () => {
  it("turns Markdown marks at the start of a paragraph into a block type", () => {
    expect(shortcut("## Goals")).toEqual({ set: { type: "heading", level: 2 }, rest: "Goals" });
    expect(shortcut("- item")).toEqual({ set: { type: "bullet" }, rest: "item" });
    expect(shortcut("1. one")).toEqual({ set: { type: "numbered" }, rest: "one" });
    expect(shortcut("[] call")).toEqual({ set: { type: "todo", checked: false }, rest: "call" });
    expect(shortcut("[x] done")).toEqual({ set: { type: "todo", checked: true }, rest: "done" });
    expect(shortcut("> said")).toEqual({ set: { type: "quote" }, rest: "said" });
    expect(shortcut("```")).toEqual({ set: { type: "code" }, rest: "" });
    expect(shortcut("#hashtag")).toBeNull();
    expect(shortcut("plain - text")).toBeNull();
  });

  it("splits a block at the caret, goes on with the same list, and ends an empty list item", () => {
    const item = block("b1", { type: "todo", text: "call Ada", checked: true, indent: 1 });
    expect(splitOps(item, "call Ada", 4)).toEqual({ caretInNew: true, ops: [{ op: "update", id: "b1", set: { text: "call" } }, { op: "insert", after: "b1", block: { type: "todo", text: " Ada", indent: 1, checked: false } }] });
    expect(splitOps(block("b2", { type: "heading", level: 1 }), "Title", 5).ops[1]).toMatchObject({ block: { type: "paragraph", text: "" } });
    expect(splitOps(block("b3", { type: "bullet" }), "", 0)).toEqual({ caretInNew: false, ops: [{ op: "update", id: "b3", set: { type: "paragraph" } }] });
  });

  it("numbers a numbered list per depth and starts again after other blocks", () => {
    const numbers = listNumbers([
      block("a", { type: "numbered" }), block("b", { type: "numbered" }), block("c", { type: "numbered", indent: 1 }), block("d", { type: "numbered" }),
      block("e", { type: "paragraph" }), block("f", { type: "numbered" }),
    ]);
    expect([...numbers.values()]).toEqual([1, 2, 1, 3, 1]);
  });
});
