import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { DOCUMENT_LIMITS as L, type DocumentBlockContent } from "../../shared/document.ts";
import { buildZip, unzipText, type ZipFixtureMember } from "../testing/zip-fixture.ts";
import { zipFiles } from "../zip-write.ts";
import { DOCX_WAITING, readDocxFile } from "./docx-job.ts";
import { DOCX_BYTES, DocxRefused, readDocx } from "./docx-read.ts";
import { documentDocx } from "./docx.ts";

const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const NS = `xmlns:w="${W}" xmlns:r="${R}" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" `
  + `xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:wp="urn:drawing"`;
const RELS = (inner: string) => `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${inner}</Relationships>`;

interface Parts { styles?: string; numbering?: string; links?: string; core?: string; document?: string; types?: string; extra?: { name: string; data: string }[] }
function files(body: string, parts: Parts = {}) {
  return [
    { name: "[Content_Types].xml", data: parts.types ?? `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>` },
    { name: "_rels/.rels", data: RELS(`<Relationship Id="a" Type="${R}/officeDocument" Target="/word/document.xml"/>`) },
    { name: "docProps/core.xml", data: `<cp:coreProperties xmlns:cp="urn:cp" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${parts.core ?? ""}</dc:title></cp:coreProperties>` },
    { name: "word/document.xml", data: parts.document ?? `<?xml version="1.0"?><w:document ${NS}><w:body>${body}<w:sectPr/></w:body></w:document>` },
    { name: "word/_rels/document.xml.rels", data: RELS(`<Relationship Id="s" Type="${R}/styles" Target="styles.xml"/><Relationship Id="n" Type="${R}/numbering" Target="../word/numbering.xml"/>${parts.links ?? ""}`) },
    { name: "word/styles.xml", data: `<w:styles ${NS}>${parts.styles ?? ""}</w:styles>` },
    { name: "word/numbering.xml", data: `<w:numbering ${NS}>${parts.numbering ?? ""}</w:numbering>` },
    ...(parts.extra ?? []),
  ];
}
const docx = (body: string, parts?: Parts) => zipFiles(files(body, parts), { deflate: true });
const read = (body: string, parts?: Parts) => readDocx(docx(body, parts));
const blocks = async (body: string, parts?: Parts) => (await read(body, parts)).blocks;
const refusal = async (file: Uint8Array) => readDocx(file).then(() => "read", (error: unknown) => (error instanceof DocxRefused ? error.code : String(error)));

const r = (text: string, props = "") => `<w:r>${props ? `<w:rPr>${props}</w:rPr>` : ""}<w:t xml:space="preserve">${text}</w:t></w:r>`;
const p = (inner: string, props = "") => `<w:p>${props ? `<w:pPr>${props}</w:pPr>` : ""}${inner}</w:p>`;
const styled = (id: string, text: string) => p(r(text), `<w:pStyle w:val="${id}"/>`);
const style = (id: string, name: string, inner = "") => `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/>${inner}</w:style>`;
const listed = (text: string, numId: number, ilvl = 0) => p(r(text), `<w:numPr><w:ilvl w:val="${ilvl}"/><w:numId w:val="${numId}"/></w:numPr>`);
const link = (id: string, target: string) => `<Relationship Id="${id}" Type="${R}/hyperlink" Target="${target}" TargetMode="External"/>`;
const tc = (inner: string, props = "") => `<w:tc>${props ? `<w:tcPr>${props}</w:tcPr>` : ""}${inner}</w:tc>`;
const tbl = (...rows: string[][]) => `<w:tbl><w:tblPr/>${rows.map((row) => `<w:tr>${row.join("")}</w:tr>`).join("")}</w:tbl>`;
const field = (type: string) => `<w:r><w:fldChar w:fldCharType="${type}"/></w:r>`;

describe("a downloaded document, opened again", () => {
  const all: DocumentBlockContent[] = [
    { type: "heading", text: "One", level: 1 }, { type: "heading", text: "Two _and_ `code`", level: 2 }, { type: "heading", text: "Three", level: 3 },
    { type: "paragraph", text: "**Ship** _soon_, ~~not~~ **_now_**, run `pnpm test`, see [the **docs**](https://seira.bot/docs?a=1&b=2#c) or [mail](mailto:a@example.com)" },
    { type: "paragraph", text: "line one\nline two" },
    { type: "paragraph", text: "\\*stars\\*, snake_case, \\_under\\_, \\`tick\\`, \\[brackets], 2 * 3 < 7 & 8, C:\\Users, https://seira.bot" },
    { type: "paragraph", text: "1986\\. A great year" },
    { type: "bullet", text: "dot" }, { type: "bullet", text: "deep **dot**", indent: 4 },
    { type: "numbered", text: "first" }, { type: "numbered", text: "second", indent: 2 },
    { type: "todo", text: "call _Ada_", checked: true }, { type: "todo", text: "write", indent: 3, checked: false }, { type: "todo", text: "", checked: false },
    { type: "quote", text: "said **so**\ntwice" },
    { type: "code", text: "if (a < b) {\n\treturn `*x*`;\n}\n\n  done" }, { type: "code", text: "next block" },
    { type: "divider" },
    { type: "table", rows: [["Item", "Cost | tax"], ["**Rent**", "\\*1\\*"], ["", "[a](https://a.example)"]] }, { type: "table", rows: [["Alone"]] },
    { type: "paragraph", text: "last" },
  ];

  it("has the same title and the same blocks, for every type", async () => {
    const state = { title: "Q1 <plan> & notes", blocks: all.map((block, i) => ({ ...block, id: `b${i}`, seq: 1, by: { kind: "person" as const, id: "p" } })) };
    const file = documentDocx(state);
    const opened = await readDocx(file);
    expect(opened.title).toBe(state.title);
    expect(opened.blocks).toEqual(all);
    expect(new Set(Object.values(opened.dropped))).toEqual(new Set([0]));
    const again = documentDocx({ title: opened.title, blocks: opened.blocks.map((block, i) => ({ ...block, id: `b${i}`, seq: 1, by: { kind: "person" as const, id: "p" } })) });
    expect(unzipText(again)).toEqual(unzipText(file));
  });
});

describe("readDocx", () => {
  it("finds the title: the Title paragraph at the start, else the file's own title, else none", async () => {
    const styles = style("Titel", "Title");
    expect(await read(p("") + styled("Titel", " My  plan ") + styled("Titel", "Part"), { styles, core: "Other" })).toMatchObject({ title: "My plan", blocks: [{ type: "heading", level: 1, text: "Part" }] });
    expect(await read(p(r("x")) + styled("Titel", "Later"), { styles, core: "From &amp; core" })).toMatchObject({ title: "From & core", blocks: [{ text: "x" }, { type: "heading", text: "Later" }] });
    expect((await read(p(r("x")))).title).toBe("");
    const long = "word ".repeat(40).trim();
    expect(await read(styled("Titel", long), { styles })).toMatchObject({ title: long, blocks: [{ type: "heading", text: long }] });
  });

  it("finds headings by the name, the outline level or the base of a style, whatever its id", async () => {
    const styles = style("berschrift2", "heading 2") + style("Judul5", "heading 5") + style("Bab", "Judul Bab", `<w:pPr><w:outlineLvl w:val="0"/></w:pPr>`)
      + style("Mine", "Mine", `<w:basedOn w:val="berschrift2"/>`) + style("Body9", "Body", `<w:basedOn w:val="Bab"/><w:pPr><w:outlineLvl w:val="9"/></w:pPr>`)
      + style("LoopA", "a", `<w:basedOn w:val="LoopB"/>`) + style("LoopB", "b", `<w:basedOn w:val="LoopA"/>`);
    const got = await blocks(["berschrift2", "Judul5", "Bab", "Mine", "Body9", "LoopA", "Heading3"].map((id) => styled(id, id)).join("") + p(r("own"), `<w:outlineLvl w:val="1"/>`), { styles });
    expect(got.map((block) => `${block.type}${block.level ?? ""}`)).toEqual(["heading2", "heading3", "heading1", "heading2", "paragraph", "paragraph", "heading3", "heading2"]);
  });

  it("drops the bold a heading has by hand", async () => {
    expect(await blocks(p(r("A", "<w:b/>") + r(" "), `<w:pStyle w:val="Heading1"/>`))).toEqual([{ type: "heading", level: 1, text: "A" }]);
  });

  it("reads bulleted, numbered and check lists through the numbering part and styles", async () => {
    const lvl = (ilvl: number, format: string, text: string) => `<w:lvl w:ilvl="${ilvl}"><w:numFmt w:val="${format}"/><w:lvlText w:val="${text}"/></w:lvl>`;
    const numbering = `<w:abstractNum w:abstractNumId="0">${lvl(0, "bullet", "•")}${lvl(1, "decimal", "%2.")}${lvl(7, "bullet", "o")}</w:abstractNum><w:abstractNum w:abstractNumId="1">${lvl(0, "upperRoman", "%1.")}${lvl(1, "none", "")}</w:abstractNum>`
      + `<w:abstractNum w:abstractNumId="2">${lvl(0, "bullet", "☐")}</w:abstractNum><w:abstractNum w:abstractNumId="3"><w:numStyleLink w:val="Linked"/></w:abstractNum>`
      + [0, 1, 2, 3].map((id) => `<w:num w:numId="${id + 1}"><w:abstractNumId w:val="${id}"/></w:num>`).join("")
      + `<w:num w:numId="5"><w:abstractNumId w:val="0"/><w:lvlOverride w:ilvl="0">${lvl(0, "decimal", "%1)")}</w:lvlOverride></w:num>`;
    const styles = style("ListNumber2", "List Number 2", `<w:pPr><w:numPr><w:numId w:val="2"/></w:numPr></w:pPr>`) + style("Linked", "Linked", `<w:pPr><w:numPr><w:numId w:val="2"/></w:numPr></w:pPr>`);
    const body = listed("dot", 1) + listed("deep number", 1, 1) + listed("deepest", 1, 7) + listed("roman", 2) + listed("no mark", 2, 1) + listed("box", 3) + listed("linked", 4) + listed("override", 5)
      + listed("unknown", 99) + listed("off", 0) + styled("ListNumber2", "by style") + p(r("☒") + r(" done"));
    expect(await blocks(body, { numbering, styles })).toEqual([
      { type: "bullet", text: "dot" }, { type: "numbered", text: "deep number", indent: 1 }, { type: "bullet", text: "deepest", indent: 4 }, { type: "numbered", text: "roman" }, { type: "paragraph", text: "no mark" },
      { type: "todo", text: "box", checked: false }, { type: "numbered", text: "linked" }, { type: "numbered", text: "override" }, { type: "bullet", text: "unknown" }, { type: "paragraph", text: "off" },
      { type: "numbered", text: "by style", indent: 1 }, { type: "todo", text: "done", checked: true },
    ]);
  });

  it("joins code written one line to a paragraph, and reads quote and code styles", async () => {
    const styles = style("SourceCode", "Source Code") + style("Zitat", "Intense Quote") + `<w:style w:type="character" w:styleId="V"><w:name w:val="Verbatim Char"/></w:style>`;
    expect(await blocks(styled("SourceCode", "a *") + styled("SourceCode", "") + styled("SourceCode", "  b") + p(r("and")) + styled("SourceCode", "c") + styled("Zitat", "q") + p(r("run ") + r("x_y", `<w:rStyle w:val="V"/>`)), { styles })).toEqual([
      { type: "code", text: "a *\n\n  b" }, { type: "paragraph", text: "and" }, { type: "code", text: "c" }, { type: "quote", text: "q" }, { type: "paragraph", text: "run `x_y`" },
    ]);
  });

  it("reads bold, italic, struck text, breaks, tabs and symbols, from runs and character styles", async () => {
    const styles = `<w:style w:type="character" w:styleId="Fett"><w:name w:val="Strong"/><w:rPr><w:b/><w:bCs/></w:rPr></w:style>`;
    const body = p(r("a ") + r("b ", "<w:b/>") + r("c", `<w:b w:val="1"/><w:i/>`) + r(" d", `<w:b w:val="false"/>`) + r(" e", `<w:rStyle w:val="Fett"/>`) + r(" f", "<w:strike/>") + r(" g", `<w:rStyle w:val="Fett"/><w:b w:val="0"/>`))
      + p(`<w:r><w:t>one</w:t><w:br/><w:t>two</w:t><w:tab/><w:t>three</w:t><w:noBreakHyphen/><w:sym w:font="Wingdings" w:char="F0FC"/><w:br w:type="page"/></w:r>`)
      + p(r("*literal* [x](y) # &amp;amp; &#x41;"));
    expect((await blocks(body, { styles })).map((block) => block.text)).toEqual(["a **b _c_** d **e** ~~f~~ g", "one\ntwo\tthree\u2011✓", "\\*literal\\* \\[x](y) # \\&amp; A"]);
  });

  it("keeps web and mail links and only the text of any other link", async () => {
    const links = link("ok", "https://a.example/x_(y)?a=1&amp;b=2") + link("mail", "mailto:a@example.com") + link("js", "javascript:alert(1)") + link("file", "file:///etc/passwd") + link("unc", "\\\\host\\share")
      + link("odd", "https://a.example/)(") + `<Relationship Id="inside" Type="${R}/hyperlink" Target="media/x.bin"/>`;
    const a = (id: string) => `<w:hyperlink r:id="${id}">${r(id)}</w:hyperlink>`;
    const body = p(["ok", "mail", "js", "file", "unc", "odd", "inside", "missing"].map(a).join(r(" ")) + `<w:hyperlink w:anchor="top">${r(" here")}</w:hyperlink>`);
    const got = await read(body, { links });
    expect(got.blocks[0]!.text).toBe("[ok](https://a.example/x_(y)?a=1&b=2) [mail](mailto:a@example.com) js file unc [odd](https://a.example/%29%28) inside missing here");
    expect(got.dropped.links).toBe(5);
  });

  it("shows a field's result and never its code, and keeps a safe HYPERLINK field", async () => {
    const code = (text: string) => `<w:r><w:instrText>${text}</w:instrText></w:r>`;
    const body = p(field("begin") + code(` HYPERLINK "https://a.example" `) + field("separate") + r("link") + field("end") + r(" p") + field("begin") + code("PAGE") + r("hidden") + field("separate") + r("3") + field("end"))
      + p(field("begin") + code(`HYPERLINK "file:///x"`) + field("separate") + r("bad") + field("end") + `<w:fldSimple w:instr=" DATE ">${r(" today")}</w:fldSimple>`)
      + p(field("begin") + code("INCLUDETEXT c:\\\\a") + r("never ends")) + p(r("after"));
    const got = await read(body);
    expect(got.blocks.map((block) => block.text)).toEqual(["[link](https://a.example) p3", "bad today", "after"]);
    expect(got.dropped.links).toBe(1);
  });

  it("keeps inserted text, skips deleted, moved-away and hidden text, and counts what it leaves out", async () => {
    const picture = `<w:r><w:drawing><wp:inline><pic:pic/></wp:inline></w:drawing></w:r>`;
    const body = p(`<w:ins w:id="1">${r("new")}</w:ins><w:del w:id="2"><w:r><w:delText>old</w:delText></w:r></w:del><w:moveFrom>${r("from")}</w:moveFrom><w:moveTo>${r(" to")}</w:moveTo>` + r("secret", "<w:vanish/>"))
      + p(picture + `<w:r><mc:AlternateContent><mc:Choice><w:drawing><w:txbxContent>${p(r("box"))}</w:txbxContent></w:drawing></mc:Choice><mc:Fallback><w:pict><v:imagedata/></w:pict></mc:Fallback></mc:AlternateContent></w:r>`)
      + p(`<w:r><w:drawing><c:chart/></w:drawing></w:r><w:r><w:object/></w:r><m:oMath/>` + `<w:r><w:footnoteReference w:id="1"/></w:r><w:r><w:commentReference w:id="1"/></w:r>`)
      + `<w:sdt><w:sdtContent>${styled("TOCHeading", "Contents")}${styled("TOC1", "One 1")}${styled("TOC2", "Two 2")}</w:sdtContent></w:sdt>` + `<w:sdt><w:sdtContent>${p(r("control"))}</w:sdtContent></w:sdt>`
      + p(`<w:r><w:pict><v:rect o:hr="t"/></w:pict></w:r>`);
    const got = await read(body);
    expect(got.blocks).toEqual([{ type: "paragraph", text: "new to" }, { type: "paragraph", text: "control" }, { type: "divider" }]);
    expect(got.dropped).toEqual({ pictures: 1, textBoxes: 1, objects: 2, equations: 1, notes: 1, comments: 1, deletedText: 2, hiddenText: 1, links: 0, tablesOfContents: 1, tableGrids: 0 });
  });

  it("reads tables: merged cells, breaks, lists and a table inside a cell become text", async () => {
    const body = tbl([tc(p(r("Head", "<w:b/>")), `<w:gridSpan w:val="2"/>`), tc(p(r("C")))], [tc(p(r("a")) + p(r("b")), `<w:vMerge w:val="restart"/>`), tc(listed("x", 1) + p("")), tc(tbl([tc(p(r("1"))), tc(p(r("2")))]) + p(""))], [tc(p(r("gone")), "<w:vMerge/>"), tc(p(r("z")))]);
    expect(await blocks(body)).toEqual([{ type: "table", rows: [["Head", "", "C"], ["a\nb", "• x", "1 | 2"], ["", "z", ""]] }]);
  });

  it("splits a long table and repeats its header, and turns a table that can't be a grid into blocks", async () => {
    const rows = Array.from({ length: 450 }, (_, i) => [tc(p(r(`r${i}`)))]);
    const long = await blocks(tbl(...rows));
    expect(long.map((block) => block.rows!.length)).toEqual([L.tableRows, L.tableRows, 52]);
    expect(long.map((block) => block.rows![0])).toEqual([["r0"], ["r0"], ["r0"]]);
    expect(long.flatMap((block) => block.rows!.slice(1)).map((row) => row[0])).toEqual(Array.from({ length: 449 }, (_, i) => `r${i + 1}`));
    const wide = await read(tbl(Array.from({ length: 21 }, (_, i) => tc(p(r(`c${i}`))))));
    expect(wide.blocks).toHaveLength(21);
    const layout = await read(tbl([tc(styled("Heading1", "Page") + p(r("x".repeat(L.cell + 1)) + `<w:r><w:drawing><pic:pic/></w:drawing></w:r>`))]));
    expect(layout.blocks.map((block) => block.type)).toEqual(["heading", "paragraph"]);
    expect(layout.dropped).toMatchObject({ pictures: 1, tableGrids: 1 });
    expect((await read(tbl([tc(p(r("a")), `<w:gridSpan w:val="999999999"/>`)]))).blocks).toEqual([{ type: "paragraph", text: "a" }]);
  });

  it("splits text over the limit of a block without losing any", async () => {
    const words = Array.from({ length: 9_000 }, (_, i) => `w${i}*`).join(" ");
    const got = await blocks(p(r(words, "<w:b/>")) + styled("Code", "line\n".repeat(10)) + p(`<w:r><w:t>${"😀".repeat(15_000)}</w:t></w:r>`));
    for (const block of got) expect(block.text!.length).toBeLessThanOrEqual(L.text);
    const bold = got.filter((block) => block.text!.startsWith("**"));
    expect(bold.length).toBeGreaterThan(2);
    expect(bold.map((block) => block.text!.slice(2, -2).replaceAll("\\*", "*")).join(" ")).toBe(words);
    expect(got.filter((block) => block.text!.startsWith("😀")).map((block) => block.text).join("")).toBe("😀".repeat(15_000));
  });

  it("reads the strict edition's namespaces, other prefixes and UTF-16", async () => {
    const document = `<?xml version="1.0" encoding="UTF-16"?><x:document xmlns:x="http://purl.oclc.org/ooxml/wordprocessingml/main"><x:body><x:p><x:pPr><x:pStyle x:val="Heading2"/></x:pPr><x:r><x:t>Größe</x:t></x:r></x:p></x:body></x:document>`;
    const file = buildZip([...files("").filter((one) => one.name !== "word/document.xml"), { name: "word/document.xml", data: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(document, "utf16le")]) }]);
    expect((await readDocx(file)).blocks).toEqual([{ type: "heading", level: 2, text: "Größe" }]);
  });
});

describe("a hostile or unreadable Word file", () => {
  const swap = (name: string, member: Partial<ZipFixtureMember>) => buildZip(files(p(r("x"))).map((one) => (one.name === name ? { ...one, ...member } : one)));

  it("refuses a file of another kind with a code that says which", async () => {
    const ole = Buffer.from("d0cf11e0a1b11ae1", "hex");
    expect(await refusal(Buffer.from("hello"))).toBe("docx_not_word");
    expect(await refusal(Buffer.alloc(0))).toBe("docx_not_word");
    expect(await refusal(zipFiles([{ name: "a.txt", data: "a" }]))).toBe("docx_not_word");
    expect(await refusal(docx("", { document: `<workbook xmlns="urn:x"/>` }))).toBe("docx_not_word");
    expect(await refusal(Buffer.concat([ole, Buffer.alloc(600)]))).toBe("docx_old_format");
    expect(await refusal(Buffer.concat([ole, Buffer.alloc(600), Buffer.from("EncryptedPackage", "utf16le")]))).toBe("docx_password");
    expect(await refusal(docx("", { types: `<Types xmlns="urn:t"><Override PartName="/word/document.xml" ContentType="application/vnd.ms-word.document.macroEnabled.main+xml"/></Types>` }))).toBe("docx_macros");
    expect(await refusal(docx("", { extra: [{ name: "word/vbaProject.bin", data: "x" }] }))).toBe("docx_macros");
  });

  it("refuses a broken archive, unsafe or repeated names, and a part that is not the size it declares", async () => {
    const good = docx(p(r("x")));
    expect(await refusal(good.subarray(0, good.length - 30))).toBe("docx_damaged");
    const corrupt = Buffer.from(good);
    corrupt.fill(0xff, corrupt.indexOf("word/document.xml") + 17, corrupt.indexOf("word/document.xml") + 60);
    expect(await refusal(corrupt)).toBe("docx_damaged");
    const locked = Buffer.from(good);
    for (let at = locked.indexOf("PK\u0001\u0002"); at >= 0; at = locked.indexOf("PK\u0001\u0002", at + 1)) locked[at + 8]! |= 1;
    expect(await refusal(locked)).toBe("docx_damaged");
    for (const name of ["../../etc/passwd", "/abs", "a\\b", "word/DOCUMENT.xml"]) expect(await refusal(docx("", { extra: [{ name, data: "x" }] })), name).toBe("docx_damaged");
    const body = files(p(r("x"))).find((one) => one.name === "word/document.xml")!.data;
    expect(await refusal(swap("word/document.xml", { data: body, declaredBytes: 40 }))).toBe("docx_damaged");
    expect(await refusal(swap("word/document.xml", { data: body, declaredBytes: 32_000_001 }))).toBe("docx_too_big");
  });

  it("refuses bombs: too many entries, a huge part, too many elements, deep nesting, a file over the limit", async () => {
    expect(await refusal(docx("", { extra: Array.from({ length: 5_000 }, (_, i) => ({ name: `x/${i}`, data: "" })) }))).toBe("docx_too_big");
    expect(await refusal(docx(" ".repeat(33_000_000)))).toBe("docx_too_big");
    expect(await refusal(docx("<w:p/>".repeat(700_000)))).toBe("docx_too_big");
    expect(await refusal(docx("<w:ins>".repeat(100_000) + "</w:ins>".repeat(100_000)))).toBe("docx_too_big");
    expect(await refusal(Buffer.concat([Buffer.from("PK\u0003\u0004"), Buffer.alloc(DOCX_BYTES)]))).toBe("docx_too_big");
    const pictures = docx(p(r("small")), { extra: [{ name: "word/media/a.bin", data: "0".repeat(60_000_000) }] });
    expect((await readDocx(pictures)).blocks).toEqual([{ type: "paragraph", text: "small" }]);
  });

  it("refuses a document type, unknown entities and XML that is not well formed", async () => {
    const bomb = `<!DOCTYPE d [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;"><!ENTITY x SYSTEM "file:///etc/passwd">]>`;
    const wrap = (inner: string, before = "") => docx("", { document: `${before}<w:document ${NS}><w:body>${inner}</w:body></w:document>` });
    expect(await refusal(wrap(p(r("&b;")), bomb))).toBe("docx_damaged");
    for (const inner of ["<w:p>", "</w:p>", "<w:p></w:r>", "<w:p a>", "<w:p a=b/>", p(r("&x;")), p(r("&constructor;")), "<w:p", "<!--", "<![CDATA["]) expect(await refusal(wrap(inner)), inner).toBe("docx_damaged");
    expect(await refusal(docx("", { styles: "<!DOCTYPE x>" }))).toBe("docx_damaged");
    expect((await readDocx(wrap(`<!-- a > b -->${p(`<w:r><w:t __proto__="x">a<![CDATA[<b>]]>&#0;</w:t></w:r>`)}`))).blocks).toEqual([{ type: "paragraph", text: "a\\<b>" }]);
  });

  it("refuses a document over the limits of one document instead of keeping a part", async () => {
    expect(await refusal(docx(p(r("x")).repeat(L.blocks + 1)))).toBe("document_too_big");
    expect(await refusal(docx(p(r("x".repeat(L.bytes + 1)))))).toBe("document_too_big");
    expect((await blocks(p(r("x")).repeat(L.blocks))).length).toBe(L.blocks);
  });

  it("gives up in time on files made to be slow", async () => {
    const links = Array.from({ length: 2 }, (_, i) => link(`l${i}`, `https://a.example/${String(i).repeat(1_900)}`)).join("");
    const many = Array.from({ length: 100_000 }, (_, i) => `<w:hyperlink r:id="l${i % 2}"><w:r><w:t>x</w:t></w:r></w:hyperlink>`).join("");
    const nested = (depth: number): string => (depth ? tbl([tc(p(r("x".repeat(3_000))) + nested(depth - 1))]) : "");
    const cases = [
      docx(p(many), { links }), docx(tbl([tc(p(many))]), { links }), docx(nested(40)),
      docx(p(`<w:r><w:t>${"\n".repeat(20_000_000)}x</w:t></w:r>`)), docx(p(r("*_`[".repeat(4_000_000)))), docx(p(r(" ".repeat(20_000_000)))), docx(p(r("x")).repeat(3), { styles: style("a", "- ".repeat(3_000_000)) }),
    ];
    for (const [i, file] of cases.entries()) {
      const started = performance.now();
      await refusal(file);
      expect(performance.now() - started, `case ${i}`).toBeLessThan(8_000);
    }
  }, 60_000);

  it("leaves no file behind", async () => {
    const folder = mkdtempSync(join(tmpdir(), "seira-docx-test-"));
    vi.stubEnv("TMPDIR", folder);
    try {
      expect(await refusal(docx("<w:p>"))).toBe("docx_damaged");
      await readDocx(docx(p(r("x"))));
      expect(readdirSync(folder)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("refuses a file while too many others wait, and takes files again after", async () => {
    const file = docx(p(r("x")));
    const taken = Array.from({ length: DOCX_WAITING }, () => readDocxFile(file));
    await expect(readDocxFile(file)).rejects.toMatchObject({ code: "docx_busy", status: 503 });
    expect(await Promise.all(taken)).toHaveLength(DOCX_WAITING);
    expect((await readDocxFile(file)).blocks).toHaveLength(1);
  });

  it("reads beside the server, stops a file that takes too long, leaves nothing behind and reads the next one", async () => {
    const folder = mkdtempSync(join(tmpdir(), "docx-job-"));
    vi.stubEnv("TMPDIR", folder);
    try {
      const slow = readDocxFile(docx("<w:p/>".repeat(500_000)), { ms: 20 });
      const next = readDocxFile(docx(p(r("next"))));
      await expect(slow).rejects.toMatchObject({ code: "docx_too_big" });
      expect((await next).blocks).toEqual([{ type: "paragraph", text: "next" }]);
      await expect(readDocxFile(docx("<w:p>"))).rejects.toMatchObject({ code: "docx_damaged", status: 400 });
      expect(readdirSync(folder)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
