import { describe, expect, it } from "vitest";

import { createEvaluator } from "../../shared/sheet-formula.ts";
import { type SheetState, type SheetTab } from "../../shared/sheet.ts";
import { zipFiles } from "../zip-write.ts";
import { sheetXlsx } from "./export.ts";
import { readSheetFile } from "./import-job.ts";
import { IMPORT_BYTES, importSheetFile, SheetImportError, type ImportedTab } from "./import.ts";

const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
/** A workbook as Excel writes it, with the given sheets, texts and styles. */
function workbook(sheets: Record<string, string>, extra: { texts?: string; styles?: string; book?: string } = {}): Buffer {
  const names = Object.keys(sheets);
  return zipFiles([
    { name: "_rels/.rels", data: `<Relationships><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
    { name: "xl/workbook.xml", data: `<?xml version="1.0"?><workbook>${extra.book ?? ""}<sheets>${names.map((name, i) => `<sheet name="${name}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>` },
    { name: "xl/_rels/workbook.xml.rels", data: `<Relationships>${names.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="/xl/worksheets/sheet${i + 1}.xml"/>`).join("")}<Relationship Id="rId98" Type="${REL}/sharedStrings" Target="sharedStrings.xml"/><Relationship Id="rId99" Type="${REL}/styles" Target="styles.xml"/></Relationships>` },
    ...names.map((name, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: `<worksheet>${sheets[name]}</worksheet>` })),
    { name: "xl/sharedStrings.xml", data: `<sst>${extra.texts ?? ""}</sst>` },
    { name: "xl/styles.xml", data: `<styleSheet>${extra.styles ?? ""}</styleSheet>` },
  ], { deflate: true });
}
const open = (file: Buffer | string, name = "Costs.xlsx") => importSheetFile(Buffer.from(file as string), name);
const refusal = (file: Buffer | string, name?: string) => open(file, name).then(() => "opened", (error: unknown) => (error instanceof SheetImportError ? error.code : `threw ${String(error)}`));
const cells = async (data: string, extra?: Parameters<typeof workbook>[1]) => (await open(workbook({ Costs: `<sheetData>${data}</sheetData>`, Rates: "<sheetData/>" }, extra)))[0]!;

describe("opening an Excel file", () => {
  it("brings back what a download of a sheet holds", async () => {
    const by = { kind: "person", id: "p" } as const;
    const tab = (id: string, name: string, one: Partial<ImportedTab>): SheetTab => ({ id, name, rows: 100, columns: 26, seq: 1, by, ...one, cells: Object.fromEntries(Object.entries(one.cells!).map(([at, v]) => [at, { v, seq: 1, by }])) });
    const first = {
      cells: { A1: "Item & <co>", B1: "Price", A2: "Tea", B2: "1250.5", A3: "'007", B3: "=SUM(B2:B2)*'Q1 plan'!A1", A4: "TRUE", B4: "=TEXTJOIN(\", \", TRUE, A2:A3)" },
      formats: { B: { kind: "currency", currency: "IDR", decimals: 0 } }, widths: { A: 210 }, styles: { A1: { bold: true, fill: "gray" }, B1: { bold: true, fill: "gray", align: "center" }, A2: { fill: "yellow" } }, frozen: { rows: 1, columns: 2 },
    } as const;
    const file = sheetXlsx({ id: "s", title: "S", tabs: [tab("t1", "Costs", first as never), tab("t2", "Q1 plan", { cells: { A1: "2" } })] } as unknown as SheetState);
    const [costs, plan] = await open(file);
    expect(costs).toEqual({ name: "Costs", rows: 100, columns: 26, ...first });
    expect(plan).toMatchObject({ name: "Q1 plan", cells: { A1: "2" }, styles: {}, formats: {} });
  });

  it("reads texts, dates, percents and looks as Excel keeps them", async () => {
    const styles = `<numFmts><numFmt numFmtId="170" formatCode="[$-409]d\\-mmm\\-yy;@"/><numFmt numFmtId="171" formatCode="&quot;Rp&quot;#,##0"/></numFmts>`
      + `<fonts><font/><font><b/></font></fonts><fills><fill/><fill/><fill><patternFill patternType="solid"><fgColor theme="4" tint="0.79"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FF1F3864"/></patternFill></fill></fills>`
      + `<cellStyleXfs><xf numFmtId="9" fontId="1"/></cellStyleXfs><cellXfs><xf/><xf numFmtId="14"/><xf numFmtId="170"/><xf numFmtId="10"/><xf numFmtId="171"/><xf fontId="1" fillId="2"><alignment horizontal="center"/></xf><xf fontId="1" fillId="3"/></cellXfs>`;
    const tab = await cells(
      `<row r="1"><c r="A1" s="5" t="s"><v>0</v></c><c r="B1" s="6" t="s"><v>1</v></c></row>`
      + `<row r="2"><c r="A2" s="1"><v>46380</v></c><c r="B2" s="3"><v>0.125</v></c><c r="C2" s="4"><v>15000</v></c><c r="D2" t="b"><v>1</v></c></row>`
      + `<row r="4"><c r="A4" s="2"><v>46380.5</v></c><c r="B4" s="3"><v>0.1</v></c><c r="C4" t="inlineStr"><is><t>12</t></is></c><c r="E4" t="e"><v>#N/A</v></c></row>`,
      { styles, texts: `<si><r><t>Due </t></r><r><t>date</t></r><rPh><t>no</t></rPh></si><si><t>=1+1</t></si>` },
    );
    expect(tab.cells).toEqual({ A1: "Due date", B1: "'=1+1", A2: "2026-12-24", B2: "0.125", C2: "15000", D2: "TRUE", A4: "2026-12-24 12:00", B4: "0.1", C4: "'12", E4: "#N/A" });
    expect(tab.formats).toEqual({ A: { kind: "date" }, B: { kind: "percent", decimals: 2 }, C: { kind: "currency", currency: "IDR", decimals: 0 } });
    expect(tab.styles).toEqual({ A1: { bold: true, fill: "blue", align: "center" }, B1: { bold: true } });
  });

  it("keeps the formulas it can compute, filled down too, and the values of the others", async () => {
    const tab = await cells(`<row r="1"><c r="A1"><v>2</v></c><c r="B1"><f t="shared" ref="B1:B3" si="0">A1*$A$1+Rates!C1</f><v>4</v></c><c r="C1"><f>WEBSERVICE("http://x")</f><v>7</v></c></row>`
      + `<row r="2"><c r="A2"><v>3</v></c><c r="B2"><f t="shared" si="0"/><v>6</v></c><c r="C2" t="str"><f>[1]Other!A1</f><v>old</v></c></row>`
      + `<row r="3"><c r="B3"><f t="shared" si="0"/><v>0</v></c><c r="C3"><f t="array" ref="C3">SUM(A1:A2*2)</f><v>10</v></c><c r="D3"><f>_xlfn.CONCAT(A1,"&amp;")</f><v>2</v></c></row>`);
    expect(tab.cells).toEqual({ A1: "2", B1: "=A1*$A$1+Rates!C1", C1: "7", A2: "3", B2: "=A2*$A$1+Rates!C2", C2: "old", B3: "=A3*$A$1+Rates!C3", C3: "10", D3: '=CONCAT(A1,"&")' });
    const one = { id: "t1", ...tab, cells: Object.fromEntries(Object.entries(tab.cells).map(([at, v]) => [at, { v }])) };
    expect(createEvaluator([one] as never).value("t1", "D3")).toBe("2&");
  });

  it("refuses a file that is damaged, locked, hostile or larger than a sheet", async () => {
    const good = workbook({ A: "<sheetData/>" });
    expect(await refusal(good.subarray(0, good.length - 30))).toBe("file_unreadable");
    expect(await refusal(zipFiles([{ name: "a.txt", data: "x" }]))).toBe("file_unreadable");
    expect(await refusal(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1]))).toBe("file_old_or_locked");
    expect(await refusal(Buffer.from([1, 0, 2, 0]), "x.csv")).toBe("file_unreadable");
    expect(await refusal(Buffer.alloc(IMPORT_BYTES + 1, 65))).toBe("file_too_big");
    expect(await refusal(workbook({ A: '<sheetData><row r="5001"><c r="A5001"><v>1</v></c></row></sheetData>' }))).toBe("file_too_big");
    expect(await refusal(workbook(Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`S${i}`, ""]))))).toBe("file_too_big");
    expect(await refusal(workbook({ A: `<!DOCTYPE x [<!ENTITY a "aaaa">]><sheetData/>` }))).toBe("file_unreadable");
    // 60 MB of blanks in a part of some 60 kB.
    const bomb = workbook({ A: `<sheetData/>${" ".repeat(60_000_000)}` });
    expect(bomb.length).toBeLessThan(200_000);
    expect(await refusal(bomb)).toBe("file_too_big");
  });

  it("stays fast on text made to be slow to read", async () => {
    const started = performance.now();
    for (const data of [`<${"a".repeat(19_000)}>`.repeat(500), "&#".repeat(3_000_000), `<c ${"a ".repeat(9_000)}>`.repeat(300), '<c r="'.repeat(1_000_000)]) await refusal(workbook({ A: `<sheetData>${data}</sheetData>` }));
    for (const data of ["<c/>".repeat(9_000_000), `<c t="inlineStr"><t>${"&#1;".repeat(9_000_000)}</t></c>`]) expect(await refusal(workbook({ A: `<sheetData>${data}</sheetData>` }))).toBe("file_too_big");
    await refusal('"'.repeat(5_000_001), "x.csv");
    expect(performance.now() - started).toBeLessThan(30_000);
  }, 60_000);
});

describe("a small file that asks for much work", () => {
  const long = (piece: string, chars: number) => piece.repeat(Math.ceil(chars / piece.length));
  const unknown = `NOPE(${long("A1+", 3_900)}1)`;
  const files: Array<[string, () => Buffer, string]> = [
    ["a date with its time many times", () => workbook({ A: `<sheetData><c r="A1" t="d"><v>${"T00:00".repeat(1_000_000)}\n</v></c></sheetData>` }), "opened"],
    ["one unknown formula for many cells", () => workbook({ A: `<sheetData><c><f t="shared" si="0">${unknown}</f></c>${'<c><f t="shared" si="0"/></c>'.repeat(500_000)}</sheetData>` }), "opened"],
    ["one known formula that leaves the tab", () => workbook({ A: `<sheetData><c r="A2"><f t="shared" si="0">${long("A1+", 3_900)}1</f></c>${'<c r="A1"><f t="shared" si="0"/></c>'.repeat(500_000)}</sheetData>` }), "file_too_big"],
    ["many unknown formulas", () => workbook({ A: `<sheetData>${`<c><f>${unknown}</f></c>`.repeat(9_000)}</sheetData>` }), "file_too_big"],
    ["one long number format for many looks", () => workbook({ A: "<sheetData/>" }, { styles: `<numFmts><numFmt numFmtId="170" formatCode="${long("0;", 19_000)}"/></numFmts><cellXfs>${'<xf numFmtId="170"/>'.repeat(1_000_000)}</cellXfs>` }), "opened"],
    ["one long shared text for many cells", () => workbook({ A: `<sheetData>${'<c t="s"><f>1</f><v>0</v></c>'.repeat(90_000)}</sheetData>` }, { texts: `<si><t>${" 1".repeat(5_000_000)}</t></si>` }), "file_too_big"],
  ];
  it.each(files)("reads it once: %s", async (_, make, expected) => {
    const file = make(), started = performance.now();
    expect(await refusal(file)).toBe(expected);
    // It takes up to 4 s on a free machine and up to three times that on a busy one. Read again for each cell, it takes minutes.
    expect(performance.now() - started).toBeLessThan(30_000);
  }, 60_000);

  it("reads the widths of the first 200 column elements and the first 1,000 number formats", async () => {
    const widths = (before: number) => open(workbook({ A: `<cols>${'<col min="1" max="1" width="20"/>'.repeat(before)}<col min="2" max="2" width="20"/></cols><sheetData/>` })).then(([tab]) => Object.keys(tab!.widths));
    expect(await widths(199)).toEqual(["A", "B"]);
    expect(await widths(200)).toEqual(["A"]);
    const formats = (before: number) => open(workbook({ A: '<sheetData><row r="1"><c r="A1" s="0"><v>0.5</v></c></row></sheetData>' }, {
      styles: `<numFmts>${Array.from({ length: before }, (_, i) => `<numFmt numFmtId="${200 + i}" formatCode="0.0"/>`).join("")}<numFmt numFmtId="9000" formatCode="0.0%"/></numFmts><cellXfs><xf numFmtId="9000"/></cellXfs>`,
    })).then(([tab]) => tab!.formats);
    expect(await formats(999)).toEqual({ A: { kind: "percent", decimals: 1 } });
    expect(await formats(1_000)).toEqual({});
  });

  it("stops a file that takes too long, and reads the next one", async () => {
    const slow = workbook({ A: `<sheetData>${"<c/>".repeat(1_400_000)}</sheetData>` });
    await expect(readSheetFile(slow, "x.xlsx", { ms: 20 })).rejects.toMatchObject({ code: "file_too_big" });
    await expect(readSheetFile(Buffer.from("PK\x03\x04 broken"), "x.xlsx")).rejects.toMatchObject({ code: "file_unreadable" });
    expect((await readSheetFile(Buffer.from("a,b\n1,2"), "x.csv"))[0]!.cells).toEqual({ A1: "a", B1: "b", A2: "1", B2: "2" });
  });
});

describe("opening a CSV file", () => {
  it("reads quotes, line breaks and the separator that the file uses", async () => {
    const [tab] = await open('\uFEFFItem;Price;"Note; more"\r\n"Tea ""green""";4;"two\nlines"\r\n;5\r\n', "Q1/costs [new].csv");
    expect(tab).toMatchObject({ name: "Q1 costs new", cells: { A1: "Item", B1: "Price", C1: "Note; more", A2: 'Tea "green"', B2: "4", C2: "two\nlines", B3: "5" } });
    expect((await open("a\tb\n1\t2", "x.tsv"))[0]!.cells).toEqual({ A1: "a", B1: "b", A2: "1", B2: "2" });
  });

  it("keeps formulas and codes as text, and numbers and dates as they are", async () => {
    const [tab] = await open('=1+1,007,+62812,1234567890123456,-2.5,2026-12-24,0.5', "x.csv");
    expect(Object.values(tab!.cells)).toEqual(["'=1+1", "'007", "'+62812", "'1234567890123456", "-2.5", "2026-12-24", "0.5"]);
  });

  it("reads files that Excel saves in other encodings", async () => {
    expect((await open(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("é\t2", "utf16le")]), "x.csv"))[0]!.cells).toEqual({ A1: "é", B1: "2" });
    expect((await open(Buffer.from("caf\xe9,2", "latin1"), "x.csv"))[0]!.cells).toEqual({ A1: "café", B1: "2" });
  });

  it("refuses more rows than a tab holds", async () => {
    expect(await refusal("a\n".repeat(5_001), "x.csv")).toBe("file_too_big");
  });
});
