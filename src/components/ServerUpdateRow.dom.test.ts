// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { intlLocale, setLocale } from "@/lib/i18n";
import type { ServerUpdateStatus } from "@/lib/server-update";
import { ApiError } from "@/state/api";
import { ServerUpdateRow } from "./ServerUpdateRow";

const api = vi.hoisted(() => vi.fn());
vi.mock("@/state/store", () => ({ api, useStore: () => ({ state: { connected: true } }) }));

const backup = { createdAt: Date.UTC(2026, 9, 9, 18), sizeMiB: 720, token: "b".repeat(32) };
const space = { neededMiB: 1800, freeMiB: 1200, backup };
const run = { outcome: "not-changed", from: "0.1.150", at: 1, reason: "no-room", space } as const;
const status: ServerUpdateStatus = { mode: "button", layout: "docker", current: run.from, latest: "0.1.151", available: true, activeTurns: 0, run };
const check = { install: "docker", available: true, current: status.current, latest: status.latest };
const updated = { ...status, run: { ...run, reason: undefined, space: undefined, outcome: "updated", to: status.latest, backupRemoved: true } };
let host: HTMLElement;
let root: Root;

function button(label: string, parent: ParentNode = document) {
  const match = [...parent.querySelectorAll("button")].find((item) => item.textContent === label);
  if (!match) throw new Error(`Missing button: ${label}`);
  return match;
}
const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]')!;
const click = async (label: string, parent?: ParentNode) => act(async () => button(label, parent).click());
const posts = () => api.mock.calls.filter(([, init]) => init?.method === "POST").map(([, init]) => JSON.parse(init.body));

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  api.mockReset().mockImplementation(async (path, init) => {
    if (path === "/api/updates/check") return check;
    if (path === "/api/updates/server") return init?.method === "POST" ? { status: updated } : status;
    throw new Error(`Unexpected route: ${path}`);
  });
  await act(async () => root.render(createElement(ServerUpdateRow, { title: "Server" })));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("identifies the older backup, focuses Cancel and sends no request on cancellation", async () => {
  const opener = button("Delete older backup…");
  opener.focus();
  api.mockClear();
  await click("Delete older backup…");
  const date = new Date(backup.createdAt).toLocaleString(intlLocale(), { dateStyle: "medium", timeStyle: "short" });
  for (const value of [date, "720 MiB"]) {
    expect(host.textContent).toContain(value);
    expect(dialog().textContent).toContain(value);
  }
  expect(dialog().textContent).toContain("permanently delete");
  expect(dialog().textContent).toContain("latest backup and all manual backups");
  expect(document.activeElement).toBe(button("Cancel"));
  await click("Cancel");
  expect(dialog()).toBeNull();
  expect(document.activeElement).toBe(opener);
  expect(api).not.toHaveBeenCalled();
});

it("sends only the selected offer on confirmation and shows the removal result", async () => {
  await click("Delete older backup…");
  await click("Delete and retry");
  expect(posts()).toEqual([{ cleanup: backup.token }]);
  expect(host.textContent).toContain("Seira deleted the older backup.");
  expect(host.textContent).not.toContain("Delete older backup");
});

it("keeps an ordinary update free of cleanup after the admin dismisses the offer", async () => {
  await click("Delete older backup…");
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
  await click("Update server");
  await click("Update server", dialog());
  expect(posts()).toEqual([{}]);
});

it("asks again before interrupting newly active bots for the same backup", async () => {
  await click("Delete older backup…");
  api.mockRejectedValueOnce(new ApiError("Busy", 409, { code: "working", status: { ...status, activeTurns: 2 } }));
  await click("Delete and retry");
  expect(dialog().textContent).toContain("Bots are answering in 2 chats");
  expect(dialog().textContent).toContain("720 MiB");
  await click("Delete and retry");
  expect(posts()).toEqual([{ cleanup: backup.token }, { interrupt: true, cleanup: backup.token }]);
});

it("does not substitute a different backup while asking about active bots", async () => {
  await click("Delete older backup…");
  const another = { ...backup, sizeMiB: 850, token: "c".repeat(32) };
  const next = { ...status, activeTurns: 1, run: { ...run, space: { ...space, backup: another } } };
  api.mockRejectedValueOnce(new ApiError("Busy", 409, { code: "working", status: next }));
  await click("Delete and retry");
  expect(dialog().textContent).toContain("no longer available");
  expect(button("Delete and retry").disabled).toBe(true);
  await click("Cancel");
  expect(posts()).toEqual([{ cleanup: backup.token }]);
});

it("reports an expired offer without another update or deletion", async () => {
  await click("Delete older backup…");
  api.mockRejectedValueOnce(new ApiError("Expired", 409, { code: "backup-changed", status }))
    .mockResolvedValueOnce({ ...status, run: undefined });
  await click("Delete and retry");
  expect(dialog()).toBeNull();
  expect(host.textContent).toContain("no longer available");
  expect(host.textContent).not.toContain("Delete older backup");
  expect(posts()).toEqual([{ cleanup: backup.token }]);
});

it("waits for the retry response before polling the previous update", async () => {
  await click("Delete older backup…");
  let finish!: () => void;
  api.mockClear().mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve({ status: updated }); }));
  await click("Delete and retry");
  expect(api).toHaveBeenCalledTimes(1);
  expect(posts()).toEqual([{ cleanup: backup.token }]);
  await act(async () => finish());
  expect(host.textContent).toContain("Seira deleted the older backup.");
});

it("hides the offer if the session loses admin access", async () => {
  await click("Delete older backup…");
  api.mockRejectedValueOnce(new ApiError("Forbidden", 403, { code: "admin_only" }));
  await click("Delete and retry");
  expect(host.textContent).not.toContain("Delete older backup");
  expect(host.textContent).not.toContain("720 MiB");
});
