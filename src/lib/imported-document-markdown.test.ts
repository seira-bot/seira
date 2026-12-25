import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { describe, expect, it } from "vitest";

import { normalizeMathDelimiters } from "../components/ChatMarkdown";
import { inlineMarkdown, type TextSpan } from "../../server/documents/inline-markdown";

interface Node { type: string; value?: string; url?: string; children?: Node[] }

/** What the app shows for a text: each visible character with its format. */
function shown(markdown: string): string[] {
  let tree: Node = { type: "root" };
  const keep = () => (root: Node) => { tree = root; };
  renderToStaticMarkup(Markdown({ children: normalizeMathDelimiters(markdown), remarkPlugins: [[remarkGfm, { singleTilde: false }], remarkMath, keep] }));
  const out: string[] = [];
  const visit = (node: Node, format: string) => {
    const marks: Record<string, string> = { strong: "b", emphasis: "i", delete: "s", inlineCode: "c", link: `<${node.url}>`, root: "", paragraph: "", text: "", break: "" };
    const next = format + (marks[node.type] ?? `!${node.type}`);
    for (const char of node.value ?? "") if (char.trim()) out.push(char + [...next].sort().join(""));
    node.children?.forEach((child) => visit(child, next));
  };
  visit(tree, "");
  return out;
}
const meant = (spans: readonly TextSpan[]) => spans.flatMap((span) => [...span.text].filter((char) => char.trim())
  .map((char) => char + [...`${span.bold ? "b" : ""}${span.italic ? "i" : ""}${span.strike ? "s" : ""}${span.code ? "c" : ""}${span.link ? `<${span.link}>` : ""}`].sort().join("")));

describe("inlineMarkdown", () => {
  it("writes plain text without needless marks", () => {
    for (const text of ["Hello, world!", "2 * 3 = 6", "a < b & c > d", "snake_case_name", "x ~ 5", "$5 and $10", "C:\\Users\\me", "(1) one, [2] two".replace(/[[\]]/g, "")]) {
      expect(inlineMarkdown([{ text }])).toBe(text);
    }
  });

  it("escapes text that looks like Markdown, so it reads back as the same text", () => {
    const texts = [
      "*a*", "**a**", "_a_", "__init__", "`a`", "``", "[a](https://b.example)", "![a](b)", "[^1]", "<b>a</b>", "<https://a.example>", "&amp; &#42;", "~~a~~", "~~~", "$x$ and $$y$$", "\\*", "a\\", "\\[x\\] \\(y\\)",
      "# a", "###### a", "> a", "- a", "+ a", "* a", "1. a", "1986. A year", "2) b", "---", "***", "___", "- - -", "- [ ] a", "a\n===", "a\n---", "a | b\n--- | ---\n1 | 2", "```js", "a\nb", "a\n- b",
    ];
    for (const text of texts) expect(shown(inlineMarkdown([{ text }])).map((char) => String.fromCodePoint(char.codePointAt(0)!)).join(""), text).toBe([...text].filter((char) => char.trim()).join(""));
  });

  it("nests marks, and keeps whitespace out of them", () => {
    expect(inlineMarkdown([{ text: "a " }, { text: "bold ", bold: true }, { text: "both", bold: true, italic: true }, { text: " end ", bold: true }, { text: "b" }])).toBe("a **bold _both_ end** b");
    expect(inlineMarkdown([{ text: "x", code: true }, { text: " " }, { text: "`y", code: true }])).toBe("`x` `` `y ``");
    expect(inlineMarkdown([{ text: "Look!" }, { text: "here", link: "https://a.example" }])).toBe("Look\\![here](https://a.example)");
    expect(inlineMarkdown([{ text: " ", bold: true }])).toBe("");
    expect(inlineMarkdown([{ text: "one\n\ntwo", bold: true }])).toBe("**one**\n\n**two**");
  });

  it("writes an address that is its own text without brackets", () => {
    const address = { text: "https://a.example/b_c?d=1", link: "https://a.example/b_c?d=1" };
    const spans = [{ text: "see " }, address, { text: " now" }];
    expect(inlineMarkdown(spans)).toBe("see https://a.example/b_c?d=1 now");
    expect(shown(inlineMarkdown(spans))).toEqual(meant(spans));
    expect(inlineMarkdown([{ text: "see" }, address])).toContain("](");
    expect(inlineMarkdown([{ ...address, bold: true }])).toContain("](");
  });

  it("links a plain address whose own signs need a backslash, and leaves other addresses as they are", () => {
    for (const text of ["https://a.example/_next/static", "https://a.example/a_-b_?q=*", "https://a.example/~~x/_y_", "http://a.example/__init__.py"]) {
      const spans = [{ text: `See ${text}, then go.` }];
      const letters = shown(inlineMarkdown(spans));
      expect(letters.map((char) => char[0]).join(""), text).toBe(`See${text},thengo.`);
      expect(letters[3]!.length, text).toBeGreaterThan(10);
      expect(letters.at(-1), text).toBe(".");
    }
    for (const text of ["https://a.example/b_c?d=1&e=2", "Go to www.example.com now", "https://a.example/(x)"]) expect(inlineMarkdown([{ text }])).toBe(text);
  });

  it("shows no backslash in an address, whatever stands in it and beside it", () => {
    const words = ["https://a.example/", "http://b.example", "www.c.example", "x", "_", "*", "~~", "$", "&amp;", "&", "[", "]", "(", ")", "\\", "`", ".", ",", " ", "/", "?q=", "-", "é"];
    let seed = 11;
    const next = (count: number) => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return Math.floor((seed / 2_147_483_648) * count); };
    const letters = (list: string[]) => list.map((char) => String.fromCodePoint(char.codePointAt(0)!)).join("");
    for (let round = 0; round < 3_000; round++) {
      const spans: TextSpan[] = Array.from({ length: 1 + next(3) }, () => ({ text: Array.from({ length: 1 + next(6) }, () => words[next(words.length)]).join(""), ...(next(4) === 0 ? { bold: true } : {}), ...(next(4) === 0 ? { italic: true } : {}) }));
      const markdown = inlineMarkdown(spans);
      expect(letters(shown(markdown)), JSON.stringify({ spans, markdown })).toBe(letters(meant(spans)));
    }
  });

  it("shows the same characters in the same format for mixed runs", () => {
    const words = ["a", "bc", " ", "  d", "e ", "*", "_", "**", "~", "~~", "`", "[", "]", "(", ")", "!", ".", ":", "$", "\\", "&", "<", ">", "#", "-", "1.", "\n", "\n\n", "é", "日本", "😀", "“q”", "\u00a0", "|", "=", "/"];
    let seed = 7;
    const next = (count: number) => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return Math.floor((seed / 2_147_483_648) * count); };
    for (let round = 0; round < 3_000; round++) {
      const spans: TextSpan[] = Array.from({ length: 1 + next(6) }, () => ({
        text: Array.from({ length: 1 + next(4) }, () => words[next(words.length)]).join(""),
        ...(next(3) === 0 ? { bold: true } : {}), ...(next(3) === 0 ? { italic: true } : {}), ...(next(5) === 0 ? { strike: true } : {}),
        ...(next(8) === 0 ? { code: true } : {}), ...(next(6) === 0 ? { link: "https://a.example/x" } : {}),
      }));
      const markdown = inlineMarkdown(spans);
      expect(shown(markdown), JSON.stringify({ spans, markdown })).toEqual(meant(spans));
    }
  });
});
