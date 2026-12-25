// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DocumentImportDropped, DocumentState } from "../../../shared/document";

const asked: string[] = [], toasts: string[] = [], deleted: string[] = [];
let answer: () => Promise<{ dropped: DocumentImportDropped }>;
const { ApiError } = await vi.importActual<typeof import("@/state/api")>("@/state/api");
vi.mock("@/state/documents", () => ({ importDocument: () => answer(), deleteUntouchedDocument: async (id: string) => { deleted.push(id); } }));
vi.mock("@/lib/power", () => ({ showToast: (text: string) => { toasts.push(text); } }));
vi.mock("../page/use-page-ask", () => ({ usePageAsk: () => (text: string) => { asked.push(text); } }));
const { DocumentStart, leftOut } = await import("./DocumentStart");

const none: DocumentImportDropped = { pictures: 0, textBoxes: 0, objects: 0, equations: 0, notes: 0, comments: 0, deletedText: 0, hiddenText: 0, links: 0, tablesOfContents: 0, tableGrids: 0 };
const doc = (seq: number): DocumentState => ({ id: "doc_0000000000000001", threadId: "t", title: "Plan", seq, blockCount: 0, createdBy: { kind: "person", id: "p" }, createdAt: 0, updatedAt: 0, blocks: [] });
let host: HTMLDivElement, root: Root;
const show = (seq = 0) => act(async () => root.render(createElement(DocumentStart, { doc: doc(seq), onBlank: () => {} })));
const button = (name: string) => [...host.querySelectorAll("button")].find((one) => one.textContent!.startsWith(name))!;
async function pick() {
  const input = host.querySelector<HTMLInputElement>("[data-document-word-file]")!;
  Object.defineProperty(input, "files", { configurable: true, value: [new File(["x"], "Plan.docx")] });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
}

beforeEach(() => { asked.length = toasts.length = deleted.length = 0; host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe("the start of an empty document", () => {
  it("asks the bot for a draft and says that it has the message", async () => {
    await show();
    await act(async () => button("Meeting notes").click());
    expect(asked).toEqual(["Write meeting notes in the open document from this chat: the decisions, and the next steps as a to-do list."]);
    expect(host.textContent).toContain("The bot has your message.");
  });

  it("opens a Word file, names what was left out, and gives up the empty document", async () => {
    answer = async () => ({ dropped: { ...none, pictures: 2, comments: 1 } });
    await show();
    await pick();
    expect(toasts).toEqual(["The Word file is open. Left out: pictures, footnotes and comments."]);
    expect(deleted).toEqual(["doc_0000000000000001"]);
    expect(leftOut(none)).toBeNull();
  });

  it.each(["Report", "Start with a blank page"])("keeps the document when %s was chosen while the file was read", async (choice) => {
    let finish = (_made: { dropped: DocumentImportDropped }) => {};
    answer = () => new Promise((resolve) => { finish = resolve; });
    await show();
    await pick();
    await act(async () => button(choice).click());
    await act(async () => root.render(null));
    await act(async () => finish({ dropped: none }));
    expect(deleted).toEqual([]);
  });

  it("says why a file did not open, and lets the person try again", async () => {
    answer = async () => { throw new ApiError("no", 400, { code: "docx_password" }); };
    await show();
    await pick();
    answer = async () => { throw new Error("offline"); };
    await pick();
    expect(toasts).toEqual(["This Word file has a password. Remove it in Word and try again.", "The Word file didn't open. Check the connection and try again."]);
    expect(button("Open a Word file").disabled).toBe(false);
  });
});
