import { describe, expect, it } from "vitest";

import { parseInline, writeInline, type InlinePiece } from "./document-inline.ts";

const plain = (text: string): InlinePiece => ({ text, marks: [] });
const styled = (text: string, ...marks: ("bold" | "italic" | "strike" | "code")[]): InlinePiece => ({ text, marks });

describe("inline Markdown of a document block", () => {
  it("reads marks, links and breaks", () => {
    expect(parseInline("a **b *c*** ~~d~~ `e*f` [g](https://x.test)\nh")).toEqual([
      plain("a "), styled("b ", "bold"), styled("c", "bold", "italic"), plain(" "), styled("d", "strike"), plain(" "), styled("e*f", "code"), plain(" "),
      { text: "g", marks: [], href: "https://x.test" }, plain("\n"), plain("h"),
    ]);
  });

  it.each([
    "plain", "a **b** c", "**a *b* c**", "*a **b***", "~~x~~", "`a`", "[a **b**](https://x.test/p?q=1)", "see https://x.test/a_b now",
    "one\ntwo", "one\n\ntwo", "snake_case and __init__", "2 * 3 * 4", "a\\*b", "$x^2$ is a formula", "costs $5 or $10", "![pic](https://x.test/a.png) after", "R&D &amp; more", "1986. A year", "# not a heading", "a | b",
  ])("keeps what %j means through a write", (source) => {
    const pieces = parseInline(source);
    expect(parseInline(writeInline(pieces))).toEqual(pieces);
  });

  it.each<[string, InlinePiece[]]>([
    ["literal marks", [plain("**not bold** _nor_ ~~this~~ `code` [x](y) <b> \\ &lt; ![i](j)")]],
    ["a mark that ends in the middle of a word", [styled("bo.", "bold"), plain("ld")]],
    ["marks side by side", [styled("a", "bold"), styled("b", "italic"), styled("c", "strike"), styled("d", "bold", "italic")]],
    ["code with backticks", [plain("run "), styled("a `b` c", "code")]],
    ["a link with brackets", [{ text: "a [b] c", marks: ["bold"], href: "https://x.test/a_(b)" }]],
    ["line starts that look like blocks", [plain("- a"), plain("\n"), plain("1. b"), plain("\n"), plain("> c"), plain("\n"), plain("# d"), plain("\n"), plain("---")]],
    ["other scripts", [styled("重要。", "bold"), plain("テスト"), styled("مهم", "italic")]],
  ])("writes %s so that it reads back the same", (_name, pieces) => {
    expect(parseInline(writeInline(pieces))).toEqual(pieces);
  });

  it("puts spaces at the edge of a mark outside it", () => {
    expect(writeInline([plain("a"), styled(" b ", "bold"), plain("c")])).toBe("a **b** c");
    expect(writeInline([styled("typing ", "bold")])).toBe("**typing**");
  });

  it("adds no marks that nobody needs", () => {
    expect(writeInline([plain("snake_case, R&D, 5 < 6, a-b, (c) [d] ends.")])).toBe("snake_case, R&D, 5 < 6, a-b, (c) \\[d] ends.");
    expect(writeInline([{ text: "https://x.test/a", marks: [], href: "https://x.test/a" }])).toBe("https://x.test/a");
  });

  it("shows a text dense with marks as it is written", () => {
    const source = "*".repeat(1_200);
    expect(parseInline(source)).toEqual([plain(source)]);
  });
});
