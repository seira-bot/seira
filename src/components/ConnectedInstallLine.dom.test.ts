// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type WindowPlace = { local: boolean; name: string; color?: string; home?: boolean; profile?: string; profileName?: string };
const fixture = vi.hoisted(() => ({
  config: {} as { cloudHome?: boolean; team?: { name: string } },
  windowChrome: undefined as "mac-inset" | "win-caption" | "native" | undefined,
}));
vi.mock("@/state/store", () => ({ useStore: () => ({ state: { config: fixture.config }, dispatch: () => {} }) }));
vi.mock("@/lib/place-look", () => ({ usePlaceLook: () => null }));
vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { windowChrome: fixture.windowChrome }, ready: true }),
}));

import { setLocale } from "@/lib/i18n";
import { ConnectedInstallLine } from "./ConnectedInstallLine";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root | null = null;

beforeEach(() => {
  setLocale("en");
  fixture.config = {};
  fixture.windowChrome = undefined;
  host = document.createElement("div");
  document.body.append(host);
});
afterEach(async () => { await act(async () => root?.unmount()); root = null; host.remove(); delete (window as { ogb?: unknown }).ogb; setLocale("en"); });

async function mount() {
  root = createRoot(host);
  await act(async () => root!.render(createElement(ConnectedInstallLine)));
  await act(async () => { await Promise.resolve(); });
}
const line = () => host.querySelector<HTMLElement>("[data-connected-install]");
const text = () => line()?.lastElementChild?.textContent;

function desktopWindow(place: WindowPlace, own = true) {
  const listeners = new Set<() => void>();
  Object.assign(window, { ogb: {
    ...(own ? { companion: {} } : {}),
    workspaces: { state: async () => place, onChanged: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); } },
  } });
  return { change: (next: WindowPlace) => { place = next; for (const listener of listeners) listener(); } };
}

describe("the install line under the composer", () => {
  it("names This computer in the desktop app's own window", async () => {
    desktopWindow({ local: true, name: "This computer" });
    await mount();
    expect(text()).toBe("Connected to This computer");
    expect(line()?.dataset.connectedInstall).toBe("computer");
  });

  it("names a server window by the name the person gave it", async () => {
    desktopWindow({ local: false, name: "Office server", color: "green" }, false);
    await mount();
    expect(text()).toBe("Connected to Office server");
    expect(line()?.dataset.connectedInstall).toBe("server");
    expect(line()?.title).toBe("Connected to Office server");
  });

  it("names the server a desktop in client mode is paired with", async () => {
    Object.assign(window, { ogb: { remoteClient: { active: true, state: async () => ({ active: true, endpoint: "https://office.example.test", serverName: "Office Mac" }) } } });
    await mount();
    expect(text()).toBe("Connected to Office Mac");
  });

  it("falls back to the paired server's host when it gave no name", async () => {
    Object.assign(window, { ogb: { remoteClient: { active: true, state: async () => ({ active: true, endpoint: "https://office.example.test:8443" }) } } });
    await mount();
    expect(text()).toBe("Connected to office.example.test:8443");
  });

  it("names the page's host in a browser", async () => {
    await mount();
    expect(text()).toBe(`Connected to ${location.host}`);
    expect(line()?.dataset.connectedInstall).toBe("server");
  });

  it("names a team's Cloud by the team", async () => {
    fixture.config = { cloudHome: true, team: { name: "Acme" } };
    await mount();
    expect(text()).toBe("Connected to Acme");
  });

  it("follows the window when it changes to another install", async () => {
    const desktop = desktopWindow({ local: true, name: "This computer" });
    await mount();
    expect(text()).toBe("Connected to This computer");
    await act(async () => { desktop.change({ local: true, name: "This computer", profile: "work", profileName: "Work" }); await Promise.resolve(); });
    expect(text()).toBe("Connected to Work");
  });

  it("stays out of a framed window, whose top bar names the install", async () => {
    fixture.windowChrome = "mac-inset";
    desktopWindow({ local: true, name: "This computer" });
    await mount();
    expect(line()).toBeNull();
  });

  it("speaks Brazilian Portuguese", async () => {
    setLocale("pt-br");
    desktopWindow({ local: false, name: "Servidor do escritório" }, false);
    await mount();
    expect(text()).toBe("Conectado a Servidor do escritório");
  });
});
