// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";

import { shortcut } from "./document-keys";
import { blockNode, documentSchema } from "./document-schema";
import { listNumbers } from "./document-view";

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

  it("numbers a numbered list per depth and starts again after other blocks", () => {
    const kinds = [["numbered", 0], ["numbered", 0], ["numbered", 1], ["numbered", 0], ["bullet", 0], ["numbered", 1], ["paragraph", 0], ["numbered", 0]] as const;
    const doc = documentSchema.node("doc", null, kinds.map(([type, indent]) => blockNode({ type, indent, text: "" }, null)));
    expect([...listNumbers(doc).values()]).toEqual([1, 2, 1, 3, 1, 1]);
  });
});
