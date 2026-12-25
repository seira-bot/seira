// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { DocumentState } from "../../../shared/document";

const by = { kind: "person", id: "p" } as const;
const shown: DocumentState = { id: "doc_0123456789abcdef", threadId: "t", title: "Brief", seq: 1, blockCount: 0, blocks: [], createdBy: by, createdAt: 0, updatedAt: 0 };
const editor = { session: null, saving: false, note: null, clearNote: () => {}, undo: () => {}, redo: () => {}, canUndo: false, canRedo: false, rename: async () => true, flush: vi.fn(async () => true) };
const pdf = { exportPdf: vi.fn(async () => {}), pdfWay: vi.fn((): "file" | "print" | null => "file") };

vi.mock("@/state/documents", async (importOriginal) => ({ ...await importOriginal<object>(), useDocument: () => ({ view: { status: "ready", doc: shown }, replace: () => {}, reload: () => {} }) }));
vi.mock("./use-document-editor", () => ({ useDocumentEditor: () => editor }));
vi.mock("./document-pdf", () => pdf);
vi.mock("./DocumentBody", () => ({ DocumentBody: () => null }));
vi.mock("../page/PageBar", () => ({ PageBar: ({ children }: { children: ReactNode }) => children }));
vi.mock("../page/PageChangeBar", () => ({ PageChangeBar: () => null }));
vi.mock("../page/use-page-changes", () => ({ usePageChanges: () => ({ since: 0 }) }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { DocumentPane } = await import("./DocumentPane");

let host: HTMLDivElement;
let root: Root;
const show = () => act(() => root.render(createElement(DocumentPane, { threadId: "t", documentId: shown.id, canWrite: false, onClose: () => {} })));
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  show();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.clearAllMocks();
});

const note = () => host.querySelector("[data-document-note]")?.textContent;
const pick = async (label: string) => {
  act(() => host.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!.click());
  await act(async () => [...host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((item) => item.textContent === label)!.click());
};

it("makes the PDF once the last words are saved, and says so until it is there", async () => {
  const saved = Promise.withResolvers<boolean>(), made = Promise.withResolvers<void>();
  editor.flush.mockReturnValueOnce(saved.promise);
  pdf.exportPdf.mockReturnValueOnce(made.promise);
  await pick("PDF (.pdf)");
  expect(note()).toBe("Getting the document ready…");
  expect(pdf.exportPdf).not.toHaveBeenCalled();
  await act(async () => saved.resolve(true));
  expect(pdf.exportPdf).toHaveBeenCalledExactlyOnceWith(shown.id, "Brief");
  await act(async () => made.resolve());
  expect(note()).toBeUndefined();
});

it("makes none without the last words, and says when it failed until that is dismissed", async () => {
  editor.flush.mockResolvedValueOnce(false);
  await pick("PDF (.pdf)");
  expect(pdf.exportPdf).not.toHaveBeenCalled();
  expect(note()).toContain("The PDF couldn't be made.");
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="Dismiss"]')!.click());
  expect(note()).toBeUndefined();
  pdf.exportPdf.mockRejectedValueOnce(new Error("no"));
  await pick("PDF (.pdf)");
  expect(note()).toContain("The PDF couldn't be made.");
});

it("says that a browser opens its print window, and offers no PDF where there is none", async () => {
  pdf.pdfWay.mockReturnValue("print");
  show();
  await pick("Print or save as PDF");
  expect(pdf.exportPdf).toHaveBeenCalledOnce();
  pdf.pdfWay.mockReturnValue(null);
  show();
  act(() => host.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!.click());
  expect([...host.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent)).toEqual(["Word document (.docx)", "Markdown (.md)"]);
});
