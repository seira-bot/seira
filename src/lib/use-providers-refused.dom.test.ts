// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const refusal = () => Object.assign(new Error("forbidden: this session lacks the admin scope"), { status: 403 });
const store = vi.hoisted(() => ({ refreshInstances: vi.fn() }));
vi.mock("@/state/store", () => ({ useStore: () => ({ refreshInstances: store.refreshInstances }) }));
vi.mock("@/state/team-people", () => ({ useTeamPeople: () => null }));

const { useProvidersRefused } = await import("./use-providers-refused");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
const seen: boolean[] = [];
function Probe() { seen.push(useProvidersRefused()); return null; }
const open = async () => {
  root = createRoot(host);
  await act(async () => root.render(createElement(Probe)));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
};
beforeEach(() => { host = document.createElement("div"); seen.length = 0; store.refreshInstances.mockReset(); });
afterEach(() => { act(() => root.unmount()); });

it("reports a refused session, and asks again when the page opens next", async () => {
  store.refreshInstances.mockRejectedValue(refusal());
  await open();
  expect(seen.at(-1)).toBe(true);
  act(() => root.unmount());
  store.refreshInstances.mockResolvedValue(undefined);
  await open();
  expect(store.refreshInstances).toHaveBeenCalledTimes(2);
  expect(seen.at(-1)).toBe(false);
});

it("stays quiet after another failure", async () => {
  store.refreshInstances.mockRejectedValue(Object.assign(new Error("busy"), { status: 503 }));
  await open();
  expect(seen.at(-1)).toBe(false);
});
