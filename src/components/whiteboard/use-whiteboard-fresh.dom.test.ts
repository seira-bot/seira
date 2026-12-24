// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => vi.fn());
vi.mock("@/state/api", () => ({ api }));
const { useWhiteboardFresh } = await import("./use-whiteboard-fresh");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let ids: string[] = [];
function Probe({ since, seq }: { since?: number; seq: number }) { ids = [...useWhiteboardFresh("wb1", since, seq)]; return null; }
const show = async (props: { since?: number; seq: number }) => { await act(async () => root.render(createElement(Probe, props))); };

beforeEach(() => { api.mockReset(); root = createRoot(document.createElement("div")); });
afterEach(() => { act(() => root.unmount()); });

it("gives the elements a bot changed after the change number, and asks again when the board moves on", async () => {
  api.mockResolvedValue({ seq: 5, elements: [{ id: "a", by: { kind: "bot", id: "rai" } }, { id: "b", by: { kind: "person", id: "ana" } }], removed: [] });
  await show({ seq: 5 });
  await show({ since: 5, seq: 5 });
  expect(api).not.toHaveBeenCalled();
  await show({ since: 3, seq: 5 });
  expect(api).toHaveBeenLastCalledWith("/api/whiteboards/wb1/changes?since=3");
  expect(ids).toEqual(["a"]);
  await show({ since: 3, seq: 6 });
  expect(api).toHaveBeenCalledTimes(2);
  await show({ seq: 6 });
  expect(ids).toEqual([]);
});

it("marks nothing when the server no longer knows that far back", async () => {
  api.mockResolvedValue({ resync: true });
  await show({ since: 1, seq: 900 });
  expect(ids).toEqual([]);
});
