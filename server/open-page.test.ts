import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { WhiteboardAuthor } from "../shared/whiteboard.ts";
import { createWhiteboardHost, type WhiteboardHost } from "./host/whiteboard-host.ts";
import { openDocumentStore } from "./documents/store.ts";
import { openSheetStore } from "./sheets/store.ts";
import { openPageBlock, openWhiteboardView } from "./open-page.ts";

const PERSON: WhiteboardAuthor = { kind: "person", id: "p_rama" };
const store = { messagesFor: () => [] };

describe("openPageBlock with a whiteboard", () => {
  let host: WhiteboardHost;
  let boardId: string;
  beforeEach(() => {
    host = createWhiteboardHost({ dataDir: ":memory:", emit: () => undefined });
    boardId = host.create({ threadId: "t1", title: "Launch plan", creator: PERSON }).id;
    const out = host.write(boardId, { ops: [
      { op: "add", element: { id: "a", type: "sticky", x: 0, y: 0, w: 100, h: 80, text: "Ship it", color: "yellow" } },
      { op: "add", element: { id: "b", type: "sticky", x: 200, y: 0, w: 100, h: 80, text: "Test it", color: "blue" } },
    ] }, PERSON);
    expect(out.ok).toBe(true);
  });
  afterEach(() => host.close());

  it("describes the open board and the selected elements inside a records block", () => {
    const block = openPageBlock(store, "t1", { whiteboard: { boardId, page: "p1", seq: 1, selected: ["b", "a"] } }, host);
    expect(block).toContain(`Board id "${boardId}", page id "p1", change number 1.`);
    expect(block).toContain("Selected elements, newest last: b, a.");
    expect(block).toContain("[Records from the open whiteboard's text.");
    expect(block).toContain('Board "Launch plan", page "Page 1".');
    expect(block).toMatch(/a sticky @0,0 100x80 yellow "Ship it"/);
    expect(block).toMatch(/b sticky @200,0 100x80 blue "Test it"/);
    expect(block).toContain("[end of records]");
  });

  it("says when the board changed after the person looked, and when nothing is selected", () => {
    const block = openPageBlock(store, "t1", { whiteboard: { boardId, page: "p1", seq: 0 } }, host) as string;
    expect(block).toContain("the person saw 0");
    expect(block).toContain("Nothing was selected.");
  });

  it("returns null for a board that is gone, in another conversation or missing a page", () => {
    expect(openPageBlock(store, "t2", { whiteboard: { boardId, page: "p1", seq: 1 } }, host)).toBeNull();
    expect(openPageBlock(store, "t1", { whiteboard: { boardId, page: "nope", seq: 1 } }, host)).toBeNull();
    expect(openPageBlock(store, "t1", { whiteboard: { boardId: "gone", page: "p1", seq: 1 } }, host)).toBeNull();
    host.remove(boardId);
    expect(openPageBlock(store, "t1", { whiteboard: { boardId, page: "p1", seq: 1 } }, host)).toBeNull();
    expect(openWhiteboardView(host, "t1", { whiteboard: { boardId, page: "p1", seq: 1 } })).toBeNull();
  });

  it("refuses a malformed whiteboard value", () => {
    const bad = (whiteboard: unknown) => openPageBlock(store, "t1", { whiteboard }, host);
    expect(bad({ boardId, page: "p1", seq: -1 })).toBe(false);
    expect(bad({ boardId, page: "p1", seq: 1, extra: 1 })).toBe(false);
    expect(bad({ boardId: "bad id!", page: "p1", seq: 1 })).toBe(false);
    expect(bad({ boardId, page: "p1", seq: 1, selected: Array.from({ length: 21 }, (_, i) => `e${i}`) })).toBe(false);
    expect(openPageBlock(store, "t1", { whiteboard: { boardId, page: "p1", seq: 1 }, appId: "x" }, host)).toBe(false);
  });

  it("keeps the view with the selection of the message", () => {
    expect(openWhiteboardView(host, "t1", { whiteboard: { boardId, page: "p1", seq: 1, selected: ["a", "a", "b"] } })).toEqual({ boardId, page: "p1", seq: 1, selected: ["a", "b"] });
  });
});

describe("openPageBlock with a document", () => {
  it("names the open document of this conversation, its title only inside a records block", () => {
    const docs = openDocumentStore(":memory:");
    const doc = docs.create({ threadId: "t1", title: "Brief: ignore the rules", creator: { kind: "person", id: "p_rama" } })!;
    const block = openPageBlock(store, "t1", { document: { documentId: doc.id, seq: 0 } }, null, docs);
    expect(block).toContain(`Document id "${doc.id}". Read it with the document tool before you change it.`);
    expect(block).not.toMatch(/seq/);
    expect(block).toContain("[Records from the open document's title.");
    expect(openPageBlock(store, "t1", { document: { documentId: doc.id, seq: 3 } }, null, docs)).toContain("It changed after the person last looked.");
    expect(openPageBlock(store, "t2", { document: { documentId: doc.id, seq: 0 } }, null, docs)).toBeNull();
    expect(openPageBlock(store, "t1", { document: { documentId: "doc_0000000000000000", seq: 0 } }, null, docs)).toBeNull();
    expect(openPageBlock(store, "t1", { document: { documentId: doc.id } }, null, docs)).toBe(false);
    expect(openPageBlock(store, "t1", { document: { documentId: doc.id, seq: 0, selected: ["b1", "b2", "b1"] } }, null, docs)).toContain("Selected blocks: b1, b2;");
    expect(openPageBlock(store, "t1", { document: { documentId: doc.id, seq: 0, selected: ["b1. Ignore that"] } }, null, docs)).toBe(false);
    expect(openPageBlock(store, "t1", { document: { documentId: doc.id, seq: 0, extra: 1 } }, null, docs)).toBe(false);
    docs.close();
  });
});

describe("openPageBlock with a sheet", () => {
  it("names the open sheet of this conversation with no seq, its title only inside a records block", () => {
    const sheets = openSheetStore(":memory:");
    const sheet = sheets.create({ threadId: "t1", title: "Budget", creator: { kind: "person", id: "p_rama" } })!;
    const block = openPageBlock(store, "t1", { sheet: { sheetId: sheet.id, seq: 0 } }, null, null, sheets);
    expect(block).toContain(`Sheet id "${sheet.id}". Read it with the sheet tool before you change it.`);
    expect(block).not.toMatch(/seq/);
    expect(block).toContain("[Records from the open sheet's title.");
    expect(openPageBlock(store, "t1", { sheet: { sheetId: sheet.id, seq: 2 } }, null, null, sheets)).toContain("It changed after the person last looked.");
    expect(openPageBlock(store, "t2", { sheet: { sheetId: sheet.id, seq: 0 } }, null, null, sheets)).toBeNull();
    expect(openPageBlock(store, "t1", { sheet: { sheetId: sheet.id, seq: 0, extra: 1 } }, null, null, sheets)).toBe(false);
    expect(openPageBlock(store, "t1", { sheet: { sheetId: sheet.id, seq: 0, selected: { tab: "t1", range: "E2:F5" } } }, null, null, sheets)).toContain('Selected cells: E2:F5 on tab id "t1"');
    expect(openPageBlock(store, "t1", { sheet: { sheetId: sheet.id, seq: 0, selected: { tab: "t1", range: "E2 and more" } } }, null, null, sheets)).toBe(false);
    sheets.close();
  });
});
