// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { SettingsShellContext, type SettingsShell } from "../settings-shell";
import type { SettingsContext } from "../settings-index";

vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/state/store", () => ({ useStore: () => ({ state: { config: null }, dispatch: vi.fn() }) }));
vi.mock("../../cloud-buy/CloudMascotScene", () => ({ CloudMascotScene: () => null }));
vi.mock("../../AppSettingsRows", async (original) => ({
  ...(await original<typeof import("../../AppSettingsRows")>()),
  LanguageRow: () => null,
  ReplayTourRow: () => null,
}));
vi.mock("../../NotificationSettingsRows", () => ({ NotificationRows: () => null }));
vi.mock("../settings-context", async (original) => ({ ...(await original<typeof import("../settings-context")>()), useOtherPlaces: () => [] }));
const { AppPage } = await import("./AppPages");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root | null = null;
const deleteEverything = vi.fn(async () => "started" as const);

const context = (patch: Partial<SettingsContext>) => ({
  desktop: true, here: true, home: true, cloud: false, team: false, client: false, admin: false, places: false, plan: false,
  organization: false, environments: false, installations: false, skills: false, advanced: false, ...patch,
}) as SettingsContext;

async function show(patch: Partial<SettingsContext> = {}) {
  const shell = { ctx: context(patch), place: { kind: "computer", name: "This computer" }, page: "app", anchor: null, go: vi.fn() } as unknown as SettingsShell;
  root = createRoot(host);
  await act(async () => { root!.render(createElement(SettingsShellContext.Provider, { value: shell }, createElement(AppPage))); });
}

beforeEach(() => {
  setLocale("en");
  vi.clearAllMocks();
  host = document.createElement("div"); document.body.append(host);
});
afterEach(async () => { await act(async () => root?.unmount()); root = null; host.remove(); document.body.innerHTML = ""; });

it("This app shows Delete everything on this computer when the desktop bridge has it, and the click calls it", async () => {
  Object.assign(window, { ogb: { deleteEverything } });
  await show();
  expect(host.textContent).toContain("Start over");
  expect(host.textContent).toContain("Delete everything on this computer");
  const button = host.querySelector<HTMLButtonElement>("[data-delete-everything]")!;
  expect(button).not.toBeNull();
  await act(async () => { button.click(); });
  expect(deleteEverything).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain("Closing Seira");
  expect(button.disabled).toBe(true);
});

it("a cancelled reset leaves the button ready", async () => {
  deleteEverything.mockResolvedValueOnce("cancelled" as never);
  Object.assign(window, { ogb: { deleteEverything } });
  await show();
  const button = host.querySelector<HTMLButtonElement>("[data-delete-everything]")!;
  await act(async () => { button.click(); });
  expect(button.disabled).toBe(false);
  expect(host.textContent).not.toContain("Closing");
});

it("a failed call says so and leaves the button ready", async () => {
  deleteEverything.mockRejectedValueOnce(new Error("boom"));
  Object.assign(window, { ogb: { deleteEverything } });
  await show();
  const button = host.querySelector<HTMLButtonElement>("[data-delete-everything]")!;
  await act(async () => { button.click(); });
  expect(host.querySelector("[role=alert]")?.textContent).toContain("Try again");
  expect(button.disabled).toBe(false);
});

it("another place's page keeps the row in place with no live button", async () => {
  Object.assign(window, { ogb: {} });
  await show({ here: false, home: false });
  expect(host.textContent).toContain("Delete everything on this computer");
  expect(host.querySelector("[data-delete-everything]")).toBeNull();
});

it("a browser tab has no such row", async () => {
  Object.assign(window, { ogb: undefined });
  await show({ desktop: false });
  expect(host.textContent).not.toContain("Delete everything");
});
