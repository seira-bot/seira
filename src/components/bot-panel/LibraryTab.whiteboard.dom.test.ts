// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { openWhiteboardFor } from "@/lib/whiteboard-open";
import type { Bot } from "@/state/store";
import type { WhiteboardSummary } from "../../../shared/whiteboard";

const fixture = vi.hoisted(() => ({ boards: [] as unknown[], pages: [] as unknown[] }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: original.initialState, dispatch: vi.fn() }) };
});
vi.mock("@/state/whiteboard-boards", async (original) => ({
  ...await original<typeof import("@/state/whiteboard-boards")>(),
  useThreadWhiteboards: () => fixture.boards,
}));

const { LibraryTab } = await import("./LibraryTab");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const bot = { id: "scout", threadId: "t-scout", name: "Scout", title: "", description: "", notifications: true, color: "green", unread: false, messages: [],
  modelSelection: { instanceId: "x", model: "x" } } as unknown as Bot;
const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  fixture.boards = [{ id: "wb-a", title: "Launch plan", updatedAt: 2 }, { id: "wb-b", title: "Pricing sketch", updatedAt: 1 }] as WhiteboardSummary[];
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => String(input).includes("/api/draft-pages") ? reply({ pages: fixture.pages }) : String(input).includes("/api/documents") ? reply({ documents: [] }) : reply({ topics: [], entries: [], text: "", exists: false, overview: {} })));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const settle = () => act(async () => { for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); });

it("opens a whiteboard of the chat in the page pane from its row in the Library tab (AC-29)", async () => {
  await act(async () => root.render(createElement(LibraryTab, { bot, onOpen: () => {} })));
  await settle();
  const rows = [...host.querySelectorAll<HTMLElement>('[data-panel-row="whiteboard"]')];
  expect(rows.map((row) => row.textContent)).toEqual(["Launch plan", "Pricing sketch"]);
  expect(openWhiteboardFor("t-scout")).toBeUndefined();
  await act(async () => rows[1]!.click());
  expect(openWhiteboardFor("t-scout")).toEqual({ boardId: "wb-b" });
});

it("lists a whiteboard made as a page once, with the whiteboards and not with the apps", async () => {
  const app = (id: string, title: string, publishedPage?: { state: "live"; title: string; url: string }) =>
    ({ id, role: "bot", kind: "app", text: "", at: 1, app: { title, doc: `doc-${id}`, source: "html" }, ...(publishedPage ? { publishedPage } : {}) });
  const online = { state: "live" as const, title: "Online map", url: "https://p.seira.page/" };
  const messages = [app("m1", "Funnel v1"), app("m2", "Funnel v2"), app("m3", "Tip calculator"), app("m4", "Online map", online)] as unknown as Bot["messages"];
  fixture.pages = [
    { threadId: "t-scout", messageId: "m4", title: "Online map", at: 4, whiteboard: true },
    { threadId: "t-scout", messageId: "m3", title: "Tip calculator", at: 3 },
    { threadId: "t-scout", messageId: "m2", title: "Funnel v2", at: 2, whiteboard: true, repeats: ["m1"] },
  ];
  await act(async () => root.render(createElement(LibraryTab, { bot: { ...bot, messages }, onOpen: () => {} })));
  await settle();
  const texts = (row: string) => [...host.querySelectorAll<HTMLElement>(`[data-panel-row="${row}"]`)].map((one) => one.textContent);
  expect(texts("whiteboard")).toEqual(["Launch plan", "Pricing sketch"]);
  expect(texts("whiteboard-page")).toEqual(["Funnel v2"]);
  expect(texts("app")).toEqual(["Tip calculator"]);
  expect(texts("page")).toHaveLength(1);
});

it("moves a whiteboard page to Estates as soon as it is online, and shows none of another conversation", async () => {
  const row = { id: "m1", role: "bot", kind: "app", text: "", at: 1, app: { title: "Funnel", doc: "d1", source: "html" } };
  const withRow = (more: object, threadId = "t-scout") => ({ ...bot, threadId, messages: [{ ...row, ...more }] }) as unknown as Bot;
  const rows = () => [...host.querySelectorAll<HTMLElement>('[data-panel-row="page"], [data-panel-row="app"], [data-panel-row="whiteboard-page"]')].map((one) => one.dataset.panelRow);
  const show = (next: Bot) => act(async () => root.render(createElement(LibraryTab, { bot: next, onOpen: () => {} })));
  fixture.pages = [{ threadId: "t-scout", messageId: "m1", title: "Funnel", at: 1, whiteboard: true }];
  await show(withRow({}));
  await settle();
  expect(rows()).toEqual(["whiteboard-page"]);
  await show(withRow({ publishedPage: { state: "live", title: "Funnel", url: "https://p.seira.page/" } }));
  expect(rows()).toEqual(["page"]);
  vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
  await show(withRow({ id: "m9" }, "t-other"));
  expect(rows()).toEqual(["app"]);
});
