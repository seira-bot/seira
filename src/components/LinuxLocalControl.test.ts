import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  localComputer: { available: false } as DesktopCapabilities["localComputer"],
  session: "wayland" as DesktopCapabilities["host"]["session"],
}));
vi.stubGlobal("window", { ogb: { platform: "linux", localControl: { enable: vi.fn(), disable: vi.fn(), retry: vi.fn() } } });
vi.mock("./DesktopCapabilities", () => ({
  useDesktopCapabilities: () => ({
    capabilities: { host: { platform: "linux", session: fixture.session, packaged: true }, localComputer: fixture.localComputer },
    ready: true,
  }),
}));

const { LinuxLocalControl } = await import("./LinuxLocalControl");
const { CUA_PLUGIN_PATH, OMARCHY_CUA_SETUP } = await import("./omarchy-cua-setup");
afterAll(() => vi.unstubAllGlobals());

describe("Omarchy setup commands", () => {
  it("install Omarchy's packages with pacman, load the plugin from either Hyprland configuration once, reload and print the status", () => {
    expect(OMARCHY_CUA_SETUP.split("\n")[0]).toBe("bash <<'SEIRA_CUA_SETUP'");
    expect(OMARCHY_CUA_SETUP.split("\n").at(-1)).toBe("SEIRA_CUA_SETUP");
    expect(OMARCHY_CUA_SETUP).toContain("sudo pacman -S --needed cua-driver-bin cua-hyprland-plugin </dev/tty");
    expect(OMARCHY_CUA_SETUP).toContain('grep -qF "$so" "$conf/hyprland.lua" ||');
    expect(OMARCHY_CUA_SETUP).toContain('grep -qF "$so" "$conf/hyprland.conf" 2>/dev/null ||');
    expect(OMARCHY_CUA_SETUP).toContain("hl.config({ plugin = { cua = { enabled = true } } })");
    expect(OMARCHY_CUA_SETUP).toContain("plugin:cua:enabled = true");
    expect(OMARCHY_CUA_SETUP).toContain("hyprctl -j cua:status");
    expect(OMARCHY_CUA_SETUP).toContain(CUA_PLUGIN_PATH);
  });
});

describe("Linux local control on Omarchy", () => {
  it("says in one sentence how to turn Cua's Hyprland plugin on, offers to set it up in a terminal, and offers Try again", () => {
    fixture.localComputer = {
      available: false,
      support: "unsupported",
      enabled: false,
      status: "unavailable",
      reasonCode: "linux-hyprland-plugin-required",
      compositor: "hyprland",
    } as DesktopCapabilities["localComputer"];
    const markup = renderToStaticMarkup(createElement(LinuxLocalControl));
    expect(markup).toContain("data-linux-hyprland-plugin-required");
    expect(markup).toContain("install and turn on Cua&#x27;s Hyprland plugin (cua-hyprland-plugin), reload Hyprland, then try again.");
    expect(markup).toContain("data-omarchy-setup");
    expect(markup).toContain("Set it up in a terminal");
    expect(markup).toContain("Show what it runs");
    expect(markup).not.toContain("cua.ai");
    expect(markup).toContain("Plugin needed");
    expect(markup).toContain("Try again");
    expect(markup).toContain("Experimental · Omarchy (Hyprland)");
    expect(markup).not.toContain("Enable local control (Beta)");
    expect(markup).not.toContain("Unavailable on Wayland");
  });

  it("describes Omarchy's own seat once ready, without the GNOME foreground prompt", () => {
    fixture.localComputer = {
      available: true,
      support: "limited",
      enabled: true,
      status: "ready",
      compositor: "hyprland",
      driverPath: "/usr/bin/cua-driver",
      driverSource: "system-package",
      driverVersion: "0.41.3",
    } as DesktopCapabilities["localComputer"];
    const markup = renderToStaticMarkup(createElement(LinuxLocalControl));
    expect(markup).toContain("own seat inside Hyprland");
    expect(markup).toContain("/usr/bin/cua-driver · 0.41.3");
    expect(markup).not.toContain("GNOME may also ask");
  });

  it("keeps the Wayland safety block on other desktops", () => {
    fixture.localComputer = {
      available: false,
      support: "unsupported",
      enabled: false,
      status: "unavailable",
      reasonCode: "linux-wayland-seat-safety-blocked",
    } as DesktopCapabilities["localComputer"];
    const markup = renderToStaticMarkup(createElement(LinuxLocalControl));
    expect(markup).toContain("Unavailable on Wayland");
    expect(markup).not.toContain("cua-hyprland-plugin");
    expect(markup).not.toContain("Try again");
    expect(markup).not.toContain("Set it up in a terminal");
  });
});
