import { afterEach, expect, it, vi } from "vitest";

const opened = vi.hoisted(() => vi.fn());
vi.mock("@/lib/document-open", () => ({ openDocument: opened }));

const { deleteUntouchedDocument, importDocument, writeDocument } = await import("./documents");

afterEach(() => { vi.unstubAllGlobals(); opened.mockClear(); });

it("sends a Word file as it is and opens the document made from it", async () => {
  const fetched = vi.fn(async (_path: string, _init: RequestInit) => Response.json({ id: "doc_0123456789abcdef", dropped: { pictures: 2 } }, { status: 201 }));
  vi.stubGlobal("fetch", fetched);
  const file = new File(["PK"], "Q1 plan & notes.docx");
  expect(await importDocument("t-1", file)).toMatchObject({ dropped: { pictures: 2 } });
  const [path, init] = fetched.mock.calls[0]!;
  expect(path).toBe("/api/documents/import?threadId=t-1&name=Q1%20plan%20%26%20notes.docx");
  expect(init).toMatchObject({ method: "POST", body: file });
  expect(new Headers(init.headers).get("content-type")).toBe("application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  expect(opened).toHaveBeenCalledWith("t-1", "doc_0123456789abcdef");
});

it("opens nothing when the file is refused", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ error: "This file is not a Word document (.docx).", code: "docx_not_word" }, { status: 400 }));
  await expect(importDocument("t-1", new File(["x"], "a.docx"))).rejects.toMatchObject({ status: 400, body: { code: "docx_not_word" } });
  expect(opened).not.toHaveBeenCalled();
});

it("lets the server decide whether a document is still untouched", async () => {
  const fetched = vi.fn(async (_path: string, _init: RequestInit) => Response.json({ ok: true, removed: false }));
  vi.stubGlobal("fetch", fetched);
  await deleteUntouchedDocument("doc_0123456789abcdef");
  expect(fetched.mock.calls[0]).toMatchObject(["/api/documents/doc_0123456789abcdef?untouched=1", { method: "DELETE" }]);
});

it("sends the key of a save with its ops", async () => {
  const fetched = vi.fn(async (_path: string, _init: RequestInit) => Response.json({ id: "doc_0123456789abcdef", seq: 4, added: ["b2"] }));
  vi.stubGlobal("fetch", fetched);
  expect(await writeDocument("doc_0123456789abcdef", 3, [], undefined, "a-key-of-the-page-1")).toMatchObject({ added: ["b2"], refused: null });
  expect(JSON.parse(fetched.mock.calls[0]![1].body as string)).toEqual({ seq: 3, ops: [], key: "a-key-of-the-page-1" });
});
