import { describe, expect, it } from "vitest";

import type { DocumentBlockContent } from "../../shared/document.ts";
import { unzipText } from "../testing/zip-fixture.ts";
import { DOCX_TEXT_LIMIT, DocxTooBig, documentDocx } from "./docx.ts";

const parts = (blocks: DocumentBlockContent[], title = "Launch brief") => unzipText(documentDocx({ title, blocks: blocks.map((block, i) => ({ ...block, id: `b${i}`, seq: 1, by: { kind: "person", id: "p" } })) }));
const body = (blocks: DocumentBlockContent[]) => parts(blocks)["word/document.xml"]!;

describe("documentDocx", () => {
  it("writes a Word package: the title, styles, numbering and core properties", () => {
    const files = parts([], "Q1 <plan> & notes");
    expect(Object.keys(files)).toEqual(["[Content_Types].xml", "_rels/.rels", "docProps/core.xml", "word/document.xml", "word/_rels/document.xml.rels", "word/styles.xml", "word/numbering.xml"]);
    expect(files["word/document.xml"]).toContain('<w:pStyle w:val="Title"/></w:pPr><w:r><w:t xml:space="preserve">Q1 &lt;plan&gt; &amp; notes</w:t></w:r>');
    expect(files["docProps/core.xml"]).toContain("<dc:title>Q1 &lt;plan&gt; &amp; notes</dc:title>");
  });

  it("turns inline Markdown into bold, italic and code runs, and web links into hyperlinks", () => {
    const xml = body([{ type: "paragraph", text: "**Ship** _soon_, run `pnpm test`, see [the docs](https://seira.bot/docs) or [this](javascript:alert(1))" }]);
    expect(xml).toContain('<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">Ship</w:t></w:r>');
    expect(xml).toContain('<w:r><w:rPr><w:i/></w:rPr><w:t xml:space="preserve">soon</w:t></w:r>');
    expect(xml).toContain('<w:rStyle w:val="CodeChar"/></w:rPr><w:t xml:space="preserve">pnpm test</w:t>');
    expect(xml).toContain('<w:hyperlink r:id="rIdL1"><w:r><w:rPr><w:rStyle w:val="Hyperlink"/></w:rPr><w:t xml:space="preserve">the docs</w:t></w:r></w:hyperlink>');
    expect(xml).not.toContain("javascript");
    expect(xml).toContain('<w:t xml:space="preserve">this</w:t>');
    const rels = parts([{ type: "paragraph", text: "[a](https://a.example/?x=1&y=2)" }])["word/_rels/document.xml.rels"]!;
    expect(rels).toContain('Id="rIdL1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://a.example/?x=1&amp;y=2" TargetMode="External"');
  });

  it("writes struck text struck, and a bare web address as a link", () => {
    const out = body([{ type: "paragraph", text: "~~old~~ see https://seira.bot/docs" }]);
    expect(out).toContain("<w:strike/>");
    expect(out).toMatch(/<w:hyperlink r:id="rIdL1"/);
  });

  it("numbers each list from 1, nests list items, and keeps to-dos, quotes, code, dividers and tables", () => {
    const files = parts([
      { type: "numbered", text: "one" }, { type: "numbered", text: "two", indent: 1 }, { type: "paragraph", text: "break" }, { type: "numbered", text: "again" },
      { type: "bullet", text: "dot" }, { type: "todo", text: "call", checked: true }, { type: "quote", text: "said" },
      { type: "code", text: "a < b\n  c", language: "ts" }, { type: "divider" }, { type: "table", rows: [["Item", "Cost"], ["Rent"]] },
    ]);
    const xml = files["word/document.xml"]!;
    expect([...xml.matchAll(/<w:ilvl w:val="(\d)"\/><w:numId w:val="(\d+)"\/>/g)].map((m) => `${m[1]}:${m[2]}`)).toEqual(["0:2", "1:2", "0:3", "0:1"]);
    expect(files["word/numbering.xml"]).toContain('<w:num w:numId="3"><w:abstractNumId w:val="1"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="1"/>');
    expect(xml).toContain('<w:t xml:space="preserve">☒ </w:t>');
    expect(xml).toContain('<w:pStyle w:val="Quote"/>');
    expect(xml).toContain('<w:pStyle w:val="Code"/></w:pPr><w:r><w:t xml:space="preserve">a &lt; b</w:t><w:br/><w:t xml:space="preserve">  c</w:t></w:r>');
    expect(xml).toContain('<w:bottom w:val="single"');
    expect(xml).toContain('<w:tr><w:trPr><w:tblHeader/></w:trPr>');
    expect(xml.match(/<w:tc>/g)).toHaveLength(4);
  });

  it("writes no images, fields or links to files, only web and mail links", () => {
    const files = parts([{ type: "paragraph", text: "![](https://example.com/a.png) [notes](file:///etc/passwd) [x](\\\\host\\share) {INCLUDETEXT \"c:\\\\a\"} [mail](mailto:a@example.com)" }]);
    const all = Object.values(files).join("");
    expect(all).not.toMatch(/<w:drawing|<w:pict|w:fldSimple|w:instrText|example\.com\/a\.png|file:|host/);
    expect(files["word/_rels/document.xml.rels"]).toContain('Target="mailto:a@example.com" TargetMode="External"');
    expect(files["word/document.xml"]).toContain("INCLUDETEXT");
  });

  it("writes a text too dense with marks as it is, so the parser can't stall the download", () => {
    const xml = parts([{ type: "paragraph", text: "*a*".repeat(600) }, { type: "paragraph", text: "**bold**" }])["word/document.xml"]!;
    expect(xml).toContain("*a**a*");
    expect(xml).toContain("<w:b/>");
  });

  it("reads only inline Markdown in a block's text, so list and heading marks stay text", () => {
    const xml = parts([
      { type: "paragraph", text: "1986. A great year" }, { type: "paragraph", text: "# 5 items" },
      { type: "bullet", text: "- 5 degrees" }, { type: "paragraph", text: "***" },
    ])["word/document.xml"]!;
    for (const text of ["1986. A great year", "# 5 items", "- 5 degrees", "***"]) expect(xml).toContain(`>${text}<`);
  });

  it("writes a long run of list marks quickly and whole", () => {
    const text = "- ".repeat(9_500);
    const started = performance.now();
    const xml = parts([{ type: "paragraph", text }])["word/document.xml"]!;
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(xml.split("- ").length).toBeGreaterThan(9_000);
  });

  it("writes an image's alt text", () => {
    expect(parts([{ type: "paragraph", text: "See ![the launch chart](https://example.com/c.png) below" }])["word/document.xml"]).toContain("the launch chart");
  });

  it("refuses a document whose Word text would pass the limit", () => {
    const lines = "\n".repeat(19_999);
    expect(() => parts(Array.from({ length: 50 }, () => ({ type: "code" as const, text: lines })))).toThrow(DocxTooBig);
    expect(DOCX_TEXT_LIMIT).toBe(20_000_000);
  });
});
