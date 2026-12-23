// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const server = vi.hoisted(() => ({ calls: [] as string[], items: [] as unknown[] }));
vi.mock("./api", () => ({ api: vi.fn(async (path: string) => { server.calls.push(path); return { items: server.items }; }) }));

import { setNeedsYou, useNeedsYou } from "./needs-you";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const question = (id: string) => ({ kind: "question", id, at: 1, botId: "eli", threadId: "t", text: "Which?" });
const Reader = ({ changed }: { changed: number }) => createElement("i", null, useNeedsYou(changed)?.map((item) => item.id).join() ?? "unread");
let root: Root;
const show = (changed: number) => act(async () => { root.render(createElement("div", null, createElement(Reader, { changed }), createElement(Reader, { changed }))); });
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(100); });

beforeEach(() => {
  vi.useFakeTimers();
  server.calls = [];
  setNeedsYou(null);
  document.body.innerHTML = "<main></main>";
  root = createRoot(document.querySelector("main")!);
});
afterEach(async () => { await act(async () => root.unmount()); vi.useRealTimers(); });

it("reads the server's list once for everything on screen, and again when something changed", async () => {
  server.items = [question("a"), question("b")];
  await show(1);
  expect(document.body.textContent).toBe("unreadunread");
  await settle();
  expect(server.calls).toEqual(["/api/needs-you"]);
  expect(document.body.textContent).toBe("a,ba,b");

  server.items = [question("b")];
  await show(2);
  await settle();
  expect(server.calls).toHaveLength(2);
  expect(document.body.textContent).toBe("bb");
});
