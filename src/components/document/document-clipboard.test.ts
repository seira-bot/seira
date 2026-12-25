// @vitest-environment happy-dom
import { DOMParser as SchemaParser } from "prosemirror-model";
import { describe, expect, it } from "vitest";

import { clipboardSerializer, copiedText, pastedBlocks, pastedHtml, textBlocks } from "./document-clipboard";
import { blockContent, blockNode, blocksOf, documentSchema } from "./document-schema";

const blocks = (html: string) => {
  const box = document.createElement("div");
  box.innerHTML = pastedHtml(html);
  return blocksOf(SchemaParser.fromSchema(documentSchema).parse(box)).map(blockContent);
};

describe("pasting into a document", () => {
  it("makes a block of each line of plain text, with its Markdown", () => {
    expect(textBlocks("# Plan\n\nFirst line\nSecond **line**\n- one\n  - two\n3. three\n- [x] done\n---\n> said\n```ts\nconst a = 1;\n\nb()\n```\n| A | B |\n|---|---|\n| 1 | x \\| y |")).toEqual([
      { type: "heading", level: 1, text: "Plan" }, { type: "paragraph", text: "First line" }, { type: "paragraph", text: "Second **line**" },
      { type: "bullet", text: "one" }, { type: "bullet", text: "two", indent: 1 }, { type: "numbered", text: "three" }, { type: "todo", text: "done", checked: true },
      { type: "divider" }, { type: "quote", text: "said" }, { type: "code", text: "const a = 1;\n\nb()", language: "ts" },
      { type: "table", rows: [["A", "B"], ["1", "x | y"]] },
    ]);
  });

  it("lays the nested lists of other apps flat", () => {
    expect(blocks("<ul><li>one<ul><li><p>two</p></li></ul></li><li><input type=checkbox checked> three</li></ul><ol><li>four</li></ol>")).toEqual([
      { type: "bullet", text: "one", indent: 0 }, { type: "bullet", text: "two", indent: 1 }, { type: "todo", text: "three", indent: 0, checked: true }, { type: "numbered", text: "four", indent: 0 },
    ]);
  });

  it("reads a page of many separate lists quickly, also a list inside a box of an item", () => {
    expect(blocks("<ul><li><div><ul><li>in</li></ul></div></li></ul>").map((one) => one.text).filter(Boolean)).toEqual(["in"]);
    const from = performance.now();
    expect(blocks("<ul><li>one</li></ul><p>and</p>".repeat(1_000))).toHaveLength(2_000);
    expect(performance.now() - from).toBeLessThan(5_000);
  });

  it("keeps bold and safe links from a web page, and drops the rest", () => {
    expect(blocks('<b style="font-weight:normal"><p><span style="font-weight:700">Bold</span> <a href="https://a.co/x">site</a> <a href="javascript:alert(1)">bad</a></p></b><script>alert(1)</script><table><thead><tr><th>A</th></tr></thead><tbody><tr><td><p>1</p><p>2</p></td></tr></tbody></table>')).toEqual([
      { type: "paragraph", text: "**Bold** [site](https://a.co/x) bad" }, { type: "table", rows: [["A"], ["1\n2"]] },
    ]);
  });

  it("gives other apps real lists, and reads its own copy back the same", () => {
    const list = [{ type: "heading", level: 2, text: "Goals" }, { type: "bullet", text: "one", indent: 0 }, { type: "bullet", text: "*two*", indent: 0 }, { type: "todo", text: "three", indent: 1, checked: true }, { type: "code", text: "a\n  b", language: "ts" }, { type: "table", rows: [["A", "B"], ["1", "2"]] }] as const;
    const doc = documentSchema.node("doc", null, list.map((one) => blockNode(one as never, null)));
    const box = document.createElement("div");
    box.append(clipboardSerializer.serializeFragment(doc.content));
    expect(box.querySelectorAll("ul")[0]!.children).toHaveLength(2);
    expect(blocks(box.innerHTML)).toEqual(list);
    expect(copiedText(doc.slice(0))).toBe("Goals\none\ntwo\nthree\na\n  b\nA\tB\n1\t2");
  });

  it("copies a picture within its document, and only its caption to another", () => {
    const picture = { type: "image", attachment: "0f8fad5b-d9cb-469f-a165-70867728950e.png", text: "Sales", width: 33 } as const;
    const doc = documentSchema.node("doc", null, [blockNode(picture, "b1")]);
    const box = document.createElement("div");
    box.append(clipboardSerializer.serializeFragment(doc.content));
    expect(blocks(box.innerHTML)).toEqual([picture]);
    const pasted = (known: boolean) => pastedBlocks(doc.slice(0, doc.content.size), () => known).content.content.map(blockContent);
    expect(pasted(true)).toEqual([picture]);
    expect(pasted(false)).toEqual([{ type: "paragraph", text: "Sales" }]);
  });
});
