import { describe, expect, it } from "vitest";

import { personBlocks, personInline, type PersonBlock, type PersonInline, type PersonListItem } from "./person-markdown";

const inline = (parts: readonly PersonInline[]): string => parts.map((part) => {
  switch (part.kind) {
    case "text": return part.text;
    case "code": return `<code>${part.text}</code>`;
    case "link": return `<a ${part.url}>${inline(part.children)}</a>`;
    default: return `<${part.kind}>${inline(part.children)}</${part.kind}>`;
  }
}).join("");
const drawn = (text: string) => inline(personInline(text));

describe("inline formats of a person's message", () => {
  it.each([
    ["**bold**", "<strong>bold</strong>"],
    ["_italic_ and *italic*", "<emphasis>italic</emphasis> and <emphasis>italic</emphasis>"],
    ["**_both_**", "<strong><emphasis>both</emphasis></strong>"],
    ["***both***", "<emphasis><strong>both</strong></emphasis>"],
    ["run `a * b`, then `c`", "run <code>a * b</code>, then <code>c</code>"],
    ["a ~~secret~~", "a <spoiler>secret</spoiler>"],
    ["see [the **docs**](https://example.com/a_b_c).", "see <a https://example.com/a_b_c>the <strong>docs</strong></a>."],
    ["(**a**), \"_b_\": **c**.", "(<strong>a</strong>), \"<emphasis>b</emphasis>\": <strong>c</strong>."],
    ["**one\ntwo**", "<strong>one\ntwo</strong>"],
    ["这是**重点**内容", "这是<strong>重点</strong>内容"],
  ])("draws %s", (text, expected) => expect(drawn(text)).toBe(expected));

  it.each([
    "one\ntwo\n\n\nthree",
    "  two spaces\n    four spaces\n\ttab  \nend",
    "snake_case_name and _private_name",
    "2*3*4 = 24, 2 * 3 * 4, x**2 + y**2",
    "#994 and # not a heading\n## neither",
    "a <b>raw</b> <img src=x onerror=alert(1)> <!-- note --> &amp; &lt;",
    "C:\\Users\\me\\*.txt and C:\\_old_\\new, \\*starred\\*",
    "src/*.ts test/*.ts **/*.tsx (*.ts|*.tsx)",
    "__init__.py and __name__",
    "https://example.com/_a_/*b*/c_d_e",
    "77~82 and ~one~",
    "![alt](https://example.com/x.png)",
    "list[0](item) and [x](y) and [text]() and [a](javascript:alert(1)) and [b](#top)",
    "[plan](docs/plan.md) [old](C:\\Users\\me\\old.md) [f](file:///etc/hosts)",
    "<https://example.com> [ref]\n\n[ref]: https://example.com",
    "$x_1$ and $5 to $6",
    "title\n===\nmore\n---\nend",
    "1. one\n2. two\n1986. A year",
    "^_^ and ^_^, -_- hi -_-",
    "(*) required, (*) optional",
    "[a](https://example.com \"the title\") [b](obsidian:note)",
    "| a | b |\n|---|---|\n| 1 | 2 |",
    "see [#A thread](seira://thread/0b0e6a52-0000-4000-8000-000000000000) now **",
  ])("keeps %j as typed", (text) => {
    expect(personBlocks(text)).toEqual([{ kind: "text", text }]);
    expect(personInline(text)).toEqual([{ kind: "text", text }]);
  });

  it("loses no character around a format", () => {
    expect(drawn("  a **b**  \n\n   c_d `e`\n")).toBe("  a <strong>b</strong>  \n\n   c_d <code>e</code>\n");
  });
});

it("keeps a name with marks whole", () => {
  const text = "ask @Q *x* Z and **@Q *x* Z** *now*";
  const names = [[4, 12], [19, 27]] as const;
  expect(inline(personInline(text, names))).toBe("ask @Q *x* Z and <strong>@Q *x* Z</strong> <emphasis>now</emphasis>");
});

it("reads a text that starts with a byte order mark", () => {
  expect(drawn("\uFEFF**bold** x")).toBe("\uFEFF<strong>bold</strong> x");
});

const item = (text: string, ...children: PersonListItem[]): PersonListItem => ({ text, children });

describe("blocks of a person's message", () => {
  it.each<[string, PersonBlock[]]>([
    ["look:\n```ts wrap\n  const a = 1;\n\n```\ndone", [
      { kind: "text", text: "look:" }, { kind: "code", code: "  const a = 1;\n", info: "ts wrap" }, { kind: "text", text: "done" },
    ]],
    ["````\n```\nx\n```\n````", [{ kind: "code", code: "```\nx\n```", info: "" }]],
    ["> one\n> two\nmy answer", [{ kind: "quote", blocks: [{ kind: "text", text: "one\ntwo" }] }, { kind: "text", text: "my answer" }]],
    ["> - a\n>\n> ```\n> x\n> ```", [{ kind: "quote", blocks: [{ kind: "list", items: [item("a")] }, { kind: "code", code: "x", info: "" }] }]],
    ["todo\n\n- a\n  more\n  - a1\n- b\n* c\nbye", [
      { kind: "text", text: "todo" }, { kind: "list", items: [item("a\nmore", item("a1")), item("b"), item("c")] }, { kind: "text", text: "bye" },
    ]],
  ])("reads %j", (text, expected) => expect(personBlocks(text)).toEqual(expected));

  it.each([
    "```\nnever closed\n- a",
    "* * *\n- - -\n---",
    ">5 people, >_< and >>> print(1)",
    ">\n>",
    "-5 degrees, -flag\n-",
    "    - four spaces",
    "~~~\ncode\n~~~",
  ])("keeps %j free of a wrong block", (text) => {
    expect(personBlocks(text).filter((block) => block.kind !== "text" && block.kind !== "list")).toEqual([]);
    if (!text.includes("\n- a")) expect(personBlocks(text)).toEqual([{ kind: "text", text }]);
  });

  it("drops the blank lines around a block, and only those", () => {
    expect(personBlocks("a\n\n\nb\n \n\n- x\n\n\t\nc\n")).toEqual([
      { kind: "text", text: "a\n\n\nb" }, { kind: "list", items: [item("x")] }, { kind: "text", text: "c\n" },
    ]);
  });

  it("keeps deep nesting shallow", () => {
    const depth = (items: readonly PersonListItem[]): number => items.length ? 1 + Math.max(...items.map((one) => depth(one.children))) : 0;
    const staircase = personBlocks(Array.from({ length: 200 }, (_, i) => `${"  ".repeat(i)}- x`).join("\n"))[0];
    expect(staircase?.kind === "list" && depth(staircase.items)).toBe(8);
    const quotes = (blocks: readonly PersonBlock[]): number => Math.max(0, ...blocks.map((block) => block.kind === "quote" ? 1 + quotes(block.blocks) : 0));
    expect(quotes(personBlocks(`${"> ".repeat(500)}x`))).toBe(5);
  });

  it("does not parse a text with thousands of marks", () => {
    for (const text of ["*a_ ".repeat(1_001), "a~~ ".repeat(1_001), "[a] ".repeat(2_001)]) expect(personInline(text)).toEqual([{ kind: "text", text }]);
    expect(personInline("**a** ".repeat(500)).filter((part) => part.kind === "strong")).toHaveLength(500);
  });

  it("leaves a very long message as typed", () => {
    const text = `**a** ${"x".repeat(50_001)}`;
    expect(personBlocks(text)).toEqual([{ kind: "text", text }]);
    expect(personInline(text)).toEqual([{ kind: "text", text }]);
  });
});
