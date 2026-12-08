// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale, t } from "@/lib/i18n";
import { SettingsShellContext, type SettingsShell } from "../settings-shell";
import type { SettingsContext } from "../settings-index";

vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/state/store", () => ({ useStore: () => ({ dispatch: vi.fn() }) }));
vi.mock("../../cloud-buy/CloudMascotScene", () => ({ CloudMascotScene: () => null }));
vi.mock("../../AppSettingsRows", async (original) => ({
  ...(await original<typeof import("../../AppSettingsRows")>()),
  LanguageRow: () => null,
  ReplayTourRow: () => null,
  UpdatesRow: () => null,
}));
vi.mock("../../NotificationSettingsRows", () => ({ NotificationRows: () => null }));
vi.mock("../settings-context", async (original) => ({ ...(await original<typeof import("../settings-context")>()), useOtherPlaces: () => [] }));
const { AppPage } = await import("./AppPages");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root | null = null;
const go = vi.fn();

const context = (patch: Partial<SettingsContext>) => ({
  desktop: true, here: false, home: false, cloud: false, team: false, client: false, admin: false, places: false, plan: false,
  organization: false, environments: false, installations: false, skills: false, advanced: false, ...patch,
}) as SettingsContext;

async function show(kind: "server" | "computer", patch: Partial<SettingsContext> = {}) {
  const name = kind === "server" ? "My VPS" : "This computer";
  const shell = { ctx: context(patch), place: { kind, name }, page: "app", anchor: null, go } as unknown as SettingsShell;
  root = createRoot(host);
  await act(async () => { root!.render(createElement(SettingsShellContext.Provider, { value: shell }, createElement(AppPage))); });
}

const appUpdate = (way: string, answer = "current") => ({ request: vi.fn(async () => answer), way: vi.fn(async () => way) });

beforeEach(() => {
  setLocale("en");
  vi.clearAllMocks();
  host = document.createElement("div"); document.body.append(host);
});
afterEach(async () => { await act(async () => root?.unmount()); root = null; host.remove(); document.body.innerHTML = ""; });

it("a server's page checks this app live and links to the server's updates", async () => {
  const bridge = appUpdate("self");
  Object.assign(window, { ogb: { appUpdate: bridge } });
  await show("server");
  expect(host.textContent).not.toContain("Check for updates from");
  const button = host.querySelector<HTMLButtonElement>("[data-app-update-here]")!;
  expect(button.disabled).toBe(false);
  await act(async () => { button.click(); });
  expect(bridge.request).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain(t("serverUpdate.appCurrent"));
  const link = host.querySelector<HTMLButtonElement>("[data-server-updates-link]")!;
  expect(link.textContent).toContain("Updates for My VPS");
  await act(async () => { link.click(); });
  expect(go).toHaveBeenCalledWith("overview", "version");
});

it("a failed request shows the failed text", async () => {
  const bridge = appUpdate("self");
  bridge.request.mockRejectedValueOnce(new Error("boom"));
  Object.assign(window, { ogb: { appUpdate: bridge } });
  await show("server");
  await act(async () => { host.querySelector<HTMLButtonElement>("[data-app-update-here]")!.click(); });
  expect(host.textContent).toContain(t("serverUpdate.appFailed"));
});

it("a store build shows how it updates and no check button", async () => {
  Object.assign(window, { ogb: { appUpdate: appUpdate("store") } });
  await show("server");
  expect(host.querySelector("[data-app-update-here]")).toBeNull();
  expect(host.textContent).toContain(t("serverUpdate.appFromStore"));
});

it("This computer's page has no server updates link", async () => {
  Object.assign(window, { ogb: { appUpdate: appUpdate("self") } });
  await show("computer", { here: true, home: true });
  expect(host.querySelector("[data-server-updates-link]")).toBeNull();
});

it("a server place with an app updater has no server updates link", async () => {
  Object.assign(window, { ogb: { updater: {}, appUpdate: appUpdate("self") } });
  await show("server");
  expect(host.querySelector("[data-server-updates-link]")).toBeNull();
});
