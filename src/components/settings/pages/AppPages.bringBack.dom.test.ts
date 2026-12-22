// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { SettingsShellContext, type SettingsShell } from "../settings-shell";

vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("../../cloud-buy/CloudMascotScene", () => ({ CloudMascotScene: () => null }));
const open = vi.fn();
vi.mock("../settings-context", async (original) => ({
  ...(await original<typeof import("../settings-context")>()),
  useOtherPlaces: () => [{ key: "computer", name: "This computer", kind: "computer", color: null, open }],
}));
const { PlacesFromHere } = await import("./AppPages");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root;
beforeEach(() => {
  setLocale("en");
  vi.clearAllMocks();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

async function mount(bringBack: boolean) {
  Object.assign(window, { ogb: { workspaces: { state: vi.fn(async () => ({ local: false, name: "Garage", ...(bringBack ? { bringBack: true } : {}) })) } } });
  const shell = { place: { kind: "server", name: "Garage" } } as unknown as SettingsShell;
  await act(async () => { root.render(createElement(SettingsShellContext.Provider, { value: shell }, createElement(PlacesFromHere))); });
}
const environments = () => host.querySelector('[data-settings-block="environments"]')!;

it("on the home server's page, This computer and the environments line both offer to bring the bots back", async () => {
  await mount(true);
  const row = host.querySelector<HTMLButtonElement>('[data-place-switch="computer"]')!;
  expect(row.textContent).toBe("Bring bots back to this computer");
  expect(environments().textContent).toContain("Change this from This computer. Bring bots back to this computer");
  expect(environments().textContent).not.toContain("Switch to This computer");
  await act(async () => { row.click(); });
  await act(async () => { [...environments().querySelectorAll("button")].find((button) => button.textContent === "Bring bots back to this computer")!.click(); });
  expect(open).toHaveBeenCalledTimes(2);
});

it("on any other server's page, both keep Switch", async () => {
  await mount(false);
  expect(host.querySelector('[data-place-switch="computer"]')!.textContent).toBe("Switch");
  expect(environments().textContent).toContain("Switch to This computer");
});
