import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { AppDocs } from "./app-docs.ts";
import { createDraftPageKind } from "./draft-page-kind.ts";

const BOARD = readFileSync(join(process.cwd(), "skills", "whiteboard", "board.html"), "utf8");
let dir: string;
let docs: AppDocs;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "draft-kind-")); docs = new AppDocs(dir); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const put = (html: string, data?: Parameters<AppDocs["put"]>[0]["data"]) => {
  const stored = docs.put({ source: "html", html, ...(data ? { data } : {}) });
  if (!stored.ok) throw new Error("not stored");
  return stored.doc;
};

it("knows the whiteboard skill's page, and the folder it came from", () => {
  const kind = createDraftPageKind(docs);
  expect(kind(put(BOARD))).toEqual({ whiteboard: true });
  expect(kind(put(BOARD, { folder: "/work/funnel" }))).toEqual({ whiteboard: true, folder: "/work/funnel" });
});

it("calls no other page a whiteboard", () => {
  const kind = createDraftPageKind(docs);
  expect(kind(put("<h1>How board-data works</h1><script>const id = 'board-data';</script>")).whiteboard).toBe(false);
  expect(kind(put("export default () => <script id=\"board-data\" type=\"application/json\">{}</script>;", { format: "jsx" })).whiteboard).toBe(false);
  expect(kind("0".repeat(64))).toEqual({ whiteboard: false });
});

it("reads each document once, and looks again for one that was missing", () => {
  const doc = put(BOARD);
  const read = vi.fn<AppDocs["read"]>().mockReturnValueOnce(null).mockImplementation((id) => docs.read(id));
  const kind = createDraftPageKind({ read });
  expect([kind(doc), kind(doc), kind(doc)].map((one) => one.whiteboard)).toEqual([false, true, true]);
  expect(read).toHaveBeenCalledTimes(2);
});

it("answers at once for a page full of script tags that never close", () => {
  const kind = createDraftPageKind(docs);
  const doc = put("<script ".repeat(32_000));
  const start = performance.now();
  expect(kind(doc).whiteboard).toBe(false);
  expect(performance.now() - start).toBeLessThan(1_000);
});
