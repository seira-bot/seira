// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/state/api";
import { api } from "@/state/store";
import { TrashSettings } from "./TrashSettings";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const dispatch = vi.hoisted(() => vi.fn());
vi.mock("@/state/store", () => ({ api: vi.fn(), useStore: () => ({ state: {}, dispatch }) }));

const DAY = 86_400_000;
const NOW = 1_000_000_000_000;
const entry = (threadId: string, title: string, days: number, kind: "bot" | "room" = "bot") =>
  ({ kind, ownerId: kind === "bot" ? "atlas" : "room", ownerName: kind === "bot" ? "Atlas" : "Launch plan", task: { threadId, title, trashedAt: NOW }, purgeAt: NOW + days * DAY });

const get = vi.mocked(api);
let host: HTMLElement;
let root: Root;

const mount = async () => {
  await act(async () => { root.render(createElement(TrashSettings, { now: () => NOW })); });
};
const button = (scope: ParentNode, label: string) => [...scope.querySelectorAll("button")].find((b) => b.textContent === label)!;

beforeEach(() => {
  get.mockReset();
  dispatch.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
});

describe("TrashSettings", () => {
  it("says the Trash is empty", async () => {
    get.mockResolvedValueOnce({ threads: [] });
    await mount();
    expect(host.textContent).toContain("Nothing in the Trash.");
  });

  it("lists each thread with its owner and the days left, in the server's order", async () => {
    get.mockResolvedValueOnce({ threads: [entry("a", "Plan the launch", 29.5, "room"), entry("b", "Fix the bug", 1)] });
    await mount();
    const text = host.textContent!;
    expect(text.indexOf("Plan the launch")).toBeLessThan(text.indexOf("Fix the bug"));
    expect(text).toContain("Launch plan · Deleted for good in 30 days");
    expect(text).toContain("Atlas · Deleted for good in 1 day");
  });

  it("restores a thread and takes it off the list", async () => {
    get.mockResolvedValueOnce({ threads: [entry("a", "Plan the launch", 20), entry("b", "Fix the bug", 10)] });
    await mount();
    get.mockResolvedValueOnce({ bot: { id: "atlas" }, task: {} });
    await act(async () => { button(host, "Restore").click(); });
    expect(get).toHaveBeenLastCalledWith("/api/bots/atlas/tasks/a/restore", { method: "POST" });
    expect(dispatch).toHaveBeenCalledWith({ type: "botPatched", bot: { id: "atlas" } });
    expect(host.textContent).not.toContain("Plan the launch");
    expect(host.textContent).toContain("Fix the bug");
  });

  it("deletes for good only after a confirmation", async () => {
    get.mockResolvedValueOnce({ threads: [entry("a", "Plan the launch", 20)] });
    await mount();
    await act(async () => { button(host, "Delete now").click(); });
    expect(get).toHaveBeenCalledTimes(1);
    const dialog = document.querySelector<HTMLElement>("[role=alertdialog], [role=dialog]")!;
    expect(dialog.textContent).toContain("Delete this conversation for good?");
    expect(dialog.textContent).toContain("This cannot be undone.");
    get.mockResolvedValueOnce({ bot: { id: "atlas" } });
    await act(async () => { button(dialog, "Delete now").click(); });
    expect(get).toHaveBeenLastCalledWith("/api/bots/atlas/tasks/a/permanent", { method: "DELETE" });
    expect(host.textContent).toContain("Nothing in the Trash.");
  });

  it("keeps the thread when the confirmation is cancelled", async () => {
    get.mockResolvedValueOnce({ threads: [entry("a", "Plan the launch", 20)] });
    await mount();
    await act(async () => { button(host, "Delete now").click(); });
    const dialog = document.querySelector<HTMLElement>("[role=alertdialog], [role=dialog]")!;
    await act(async () => { button(dialog, "Cancel").click(); });
    expect(get).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("Plan the launch");
  });

  it("keeps the row and shows a plain error after the list refreshes, when removal does not finish", async () => {
    get.mockResolvedValueOnce({ threads: [entry("a", "Plan the launch", 20)] });
    await mount();
    await act(async () => { button(host, "Delete now").click(); });
    const dialog = document.querySelector<HTMLElement>("[role=alertdialog], [role=dialog]")!;
    get.mockRejectedValueOnce(new ApiError("removal not finished", 409, { error: "removal not finished" }));
    get.mockResolvedValueOnce({ threads: [entry("a", "Plan the launch", 20)] });
    await act(async () => { button(dialog, "Delete now").click(); });
    expect(get).toHaveBeenLastCalledWith("/api/trash");
    expect(host.textContent).toContain("Plan the launch");
    const alert = host.querySelector("[role=alert]");
    expect(alert?.textContent).toBe("That didn't work. Try again.");
    expect(host.textContent).not.toContain("removal not finished");
  });
});
