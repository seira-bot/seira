import { describe, expect, it } from "vitest";

import type { DocumentBlockContent } from "../../shared/document.ts";
import { gifFixture, jpegFixture, pngFixture, webpFixture } from "../testing/picture-fixture.ts";
import { unzipText } from "../testing/zip-fixture.ts";
import { DOCX_PICTURE_BYTES, DOCX_TEXT_LIMIT, DocxTooBig, documentDocx, type PictureReader } from "./docx.ts";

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

  it("leaves single tildes and pipes as text", () => {
    const xml = body([{ type: "paragraph", text: "~~old~~ 77~82~" }, { type: "paragraph", text: "a | b\n--- | ---" }]);
    expect(xml).toContain('<w:r><w:rPr><w:strike/></w:rPr><w:t xml:space="preserve">old</w:t></w:r><w:r><w:t xml:space="preserve"> 77~82~</w:t></w:r>');
    expect(xml).toContain('<w:t xml:space="preserve">a | b</w:t><w:br/><w:t xml:space="preserve">--- | ---</w:t>');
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
    expect(xml).toContain('<w:pStyle w:val="Code"/><w:keepLines/></w:pPr><w:r><w:t xml:space="preserve">a &lt; b</w:t><w:br/><w:t xml:space="preserve">  c</w:t></w:r>');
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

  describe("with pictures", () => {
    const stored: Record<string, Buffer> = { "a.png": pngFixture(40, 20), "b.jpg": jpegFixture(4_000, 1_000), "c.gif": gifFixture(10, 9_000), "d.webp": webpFixture(5, 5), "broken.png": Buffer.from("<svg/>") };
    const withPictures = (blocks: DocumentBlockContent[], read: PictureReader = (name) => stored[name] ?? null) =>
      unzipText(documentDocx({ title: "T", blocks: blocks.map((block, i) => ({ ...block, id: `b${i}`, seq: 1, by: { kind: "person", id: "p" } })) }, { picture: read }));
    const TEXT_WIDTH = 5_731_510;

    it("embeds each PNG, JPEG and GIF once, with its type, its relationship and its alt text", () => {
      const files = withPictures([
        { type: "image", attachment: "a.png", text: "Sales <Q3> & \"more\"" }, { type: "image", attachment: "b.jpg" }, { type: "image", attachment: "a.png", width: 50 }, { type: "image", attachment: "c.gif" },
      ]);
      expect(Object.keys(files).filter((name) => name.startsWith("word/media/"))).toEqual(["word/media/image1.png", "word/media/image2.jpeg", "word/media/image3.gif"]);
      const types = files["[Content_Types].xml"]!;
      for (const [extension, mime] of [["png", "image/png"], ["jpeg", "image/jpeg"], ["gif", "image/gif"]]) expect(types.split(`<Default Extension="${extension}" ContentType="${mime}"/>`)).toHaveLength(2);
      expect(types.lastIndexOf("<Default")).toBeLessThan(types.indexOf("<Override"));
      const xml = files["word/document.xml"]!, rels = files["word/_rels/document.xml.rels"]!;
      expect([...xml.matchAll(/r:embed="(\w+)"/g)].map((match) => match[1])).toEqual(["rIdP1", "rIdP2", "rIdP1", "rIdP3"]);
      expect([...rels.matchAll(/Id="(rIdP\d)" Type="[^"]+\/image" Target="([^"]+)"/g)].map((match) => `${match[1]} ${match[2]}`)).toEqual(["rIdP1 media/image1.png", "rIdP2 media/image2.jpeg", "rIdP3 media/image3.gif"]);
      expect(rels).not.toMatch(/image\d[^>]*TargetMode/);
      expect(xml).toContain('<wp:docPr id="1" name="Picture 1" descr="Sales &lt;Q3&gt; &amp; &quot;more&quot;"/>');
      expect(new Set([...xml.matchAll(/<wp:docPr id="(\d+)"/g)].map((match) => match[1])).size).toBe(4);
      expect([...xml.matchAll(/<wp:extent cx="(\d+)" cy="(\d+)"/g)].map((match) => [Number(match[1]), Number(match[2])])).toEqual([
        [40 * 9_525, 20 * 9_525], [TEXT_WIDTH, Math.round(TEXT_WIDTH / 4)], [TEXT_WIDTH / 2, Math.round(TEXT_WIDTH / 4)], [Math.round(8_863_330 / 900), 8_863_330],
      ]);
    });

    it("writes the caption in place of a WebP, a picture that is gone and one that is damaged", () => {
      const files = withPictures([{ type: "image", attachment: "d.webp", text: "Chart" }, { type: "image", attachment: "gone.png" }, { type: "image", attachment: "broken.png", text: "Logo" }]);
      const xml = files["word/document.xml"]!;
      for (const text of ["[Picture: Chart]", "[Picture]", "[Picture: Logo]"]) expect(xml).toContain(`>${text}<`);
      expect(xml).not.toContain("<w:drawing");
      expect(Object.keys(files).some((name) => name.startsWith("word/media/"))).toBe(false);
    });

    it("stops embedding at the picture limit", () => {
      const big = Buffer.concat([pngFixture(1, 1), Buffer.alloc(DOCX_PICTURE_BYTES / 2)]);
      const files = withPictures([{ type: "image", attachment: "one.png" }, { type: "image", attachment: "two.png", text: "Second" }, { type: "image", attachment: "a.png" }], (name) => stored[name] ?? big);
      expect(files["word/document.xml"]!.match(/<w:drawing>/g)).toHaveLength(2);
      expect(files["word/document.xml"]).toContain("[Picture: Second]");
    });

    it("asks for no more bytes than still fit, and for none of a picture Word can't show", () => {
      const asked: Array<[string, number]> = [], big = Buffer.concat([pngFixture(1, 1), Buffer.alloc(DOCX_PICTURE_BYTES / 2)]);
      withPictures(["one.png", "d.webp", "two.png"].map((attachment) => ({ type: "image", attachment })), (name, most) => {
        asked.push([name, most]);
        return big;
      });
      expect(asked).toEqual([["one.png", DOCX_PICTURE_BYTES], ["two.png", DOCX_PICTURE_BYTES - big.length]]);
    });
  });
});
