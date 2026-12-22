// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import { ActivitySection } from "./ActivitySection";

const api = vi.hoisted(() => vi.fn());
vi.mock("@/state/store", () => ({ api }));

let host: HTMLDivElement;
let root: Root;
const PEER = { id: "0123456789abcdef", name: "Branch office" };
const field = (label: string) => [...host.querySelectorAll("label")].find((one) => one.textContent?.startsWith(label))?.querySelector("select");
const pick = async (label: string, value: string) => {
  const select = field(label)!;
  await act(async () => { select.value = value; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
};
const mount = async () => {
  await act(async () => { root.render(createElement(ActivitySection)); });
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  setLocale("en");
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  api.mockReset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("filters by a linked server, keeps it in the list when the dates have none, and drops it for another kind of row", async () => {
  api.mockResolvedValueOnce({ entries: [], total: 0, peers: [PEER], retentionDays: 180 }).mockResolvedValue({ entries: [], total: 0, peers: [], retentionDays: 180 });
  await mount();
  await pick("Linked server or agent", PEER.id);
  expect(api).toHaveBeenLastCalledWith(`/api/admin-activity?what=linked-server&peer=${PEER.id}`);
  expect(field("Linked server or agent")!.value).toBe(PEER.id);
  await pick("What", "bot");
  expect(api).toHaveBeenLastCalledWith("/api/admin-activity?what=bot");
});

it("shows no linked server filter when no row names one", async () => {
  api.mockResolvedValue({ entries: [], total: 0, peers: [], retentionDays: 180 });
  await mount();
  expect(field("Linked server or agent")).toBeUndefined();
});
