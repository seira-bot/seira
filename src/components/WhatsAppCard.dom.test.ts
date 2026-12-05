// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import type { WhatsAppInstall } from "../../shared/whatsapp-app";

const advanced = vi.hoisted(() => ({ on: false }));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => advanced.on }));

const { WhatsAppCard } = await import("./WhatsAppCard");

let host: HTMLDivElement;
let root: Root;
const $ = <T extends Element = HTMLElement>(selector: string) => host.querySelector<T>(selector);
const text = () => host.textContent ?? "";
const buttons = () => [...host.querySelectorAll("button")].map((button) => button.textContent);

function show(state: WhatsAppInstall, handlers: { onInstall?: () => void; onInstallFromFile?: () => void; onLink?: () => void; onOpenNumbers?: () => void } = {}) {
  flushSync(() => root.render(createElement(WhatsAppCard, { state, advanced: advanced.on, onInstall: handlers.onInstall ?? (() => {}), onInstallFromFile: handlers.onInstallFromFile ?? (() => {}), ...(handlers.onLink ? { onLink: handlers.onLink } : {}), ...(handlers.onOpenNumbers ? { onOpenNumbers: handlers.onOpenNumbers } : {}) })));
}

beforeEach(() => {
  setLocale("en");
  advanced.on = false;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

describe("the WhatsApp card in Apps", () => {
  it("offers one Install button with the size, and says where it installs", () => {
    const onInstall = vi.fn();
    show({ phase: "idle", totalMb: 14 }, { onInstall });
    expect(text()).toContain("Chat with customers from your own number");
    expect(text()).toContain("Installs on This computer");
    expect(buttons()).toEqual(["Install · 14 MB"]);
    host.querySelector("button")?.click();
    expect(onInstall).toHaveBeenCalledTimes(1);
  });

  it("shows the download in MB with a progress bar that screen readers can read", () => {
    show({ phase: "installing", step: "download", doneMb: 8.2, totalMb: 14 });
    expect(text()).toContain("Installing… 8.2 of 14 MB");
    const bar = $("[role=progressbar]");
    expect(bar?.getAttribute("aria-label")).toBe("Installing WhatsApp");
    expect(bar?.getAttribute("aria-valuenow")).toBe("59");
    expect($("[aria-current=step]")?.textContent).toBe("Download");
    expect(buttons()).toEqual([]);
  });

  it("says Checking and then Starting, and marks the step it is on", () => {
    show({ phase: "installing", step: "check", doneMb: 14, totalMb: 14 });
    expect(text()).toContain("Checking…");
    expect($("[aria-current=step]")?.textContent).toBe("Check");
    show({ phase: "installing", step: "start", doneMb: 14, totalMb: 14 });
    expect(text()).toContain("Starting…");
    expect($("[aria-current=step]")?.textContent).toBe("Start");
    expect($("[role=progressbar]")?.getAttribute("aria-valuenow")).toBe("100");
  });

  it("shows the error inline with Try again, and no file choice in Simple", () => {
    const onInstall = vi.fn();
    show({ phase: "failed", reason: "download", totalMb: 14 }, { onInstall });
    expect($("[role=alert]")?.textContent).toBe("Couldn't download WhatsApp. Check that this computer is online, then try again.");
    expect(buttons()).toEqual(["Try again"]);
    host.querySelector("button")?.click();
    expect(onInstall).toHaveBeenCalledTimes(1);
  });

  it("adds Install from a file in Advanced mode only", () => {
    advanced.on = true;
    show({ phase: "failed", reason: "download", totalMb: 14 });
    expect(buttons()).toEqual(["Try again", "Install from a file…"]);
  });

  it("starts the install from a file only when a file is chosen", () => {
    advanced.on = true;
    const onInstallFromFile = vi.fn();
    show({ phase: "failed", reason: "download", totalMb: 14 }, { onInstallFromFile });
    const input = $<HTMLInputElement>("input[type=file]");
    expect(input).not.toBeNull();
    input?.dispatchEvent(new Event("change", { bubbles: true }));
    expect(onInstallFromFile).not.toHaveBeenCalled();
    Object.defineProperty(input, "files", { value: [new File(["x"], "a.bin")], configurable: true });
    input?.dispatchEvent(new Event("change", { bubbles: true }));
    expect(onInstallFromFile).toHaveBeenCalledTimes(1);
  });

  it("uses the shorter error when the check fails", () => {
    show({ phase: "failed", reason: "check", totalMb: 14 });
    expect($("[role=alert]")?.textContent).toBe("Couldn't install WhatsApp. Try again.");
  });

  it("shows an installed card without a button when nothing can be linked", () => {
    show({ phase: "installed" });
    expect(text()).toContain("Installed on This computer");
    expect(buttons()).toEqual([]);
  });

  it("offers Link a number once installed, and only then", () => {
    const onLink = vi.fn();
    show({ phase: "installed" }, { onLink });
    expect(buttons()).toEqual(["Link a number"]);
    host.querySelector("button")?.click();
    expect(onLink).toHaveBeenCalledTimes(1);
    show({ phase: "idle", totalMb: 14 }, { onLink });
    expect(buttons()).toEqual(["Install · 14 MB"]);
  });

  it("offers Numbers next to Link a number once installed, and only then", () => {
    const onOpenNumbers = vi.fn();
    show({ phase: "installed" }, { onLink: () => {}, onOpenNumbers });
    expect(buttons()).toEqual(["Numbers", "Link a number"]);
    host.querySelector("button")?.click();
    expect(onOpenNumbers).toHaveBeenCalledTimes(1);
    show({ phase: "idle", totalMb: 14 }, { onLink: () => {}, onOpenNumbers });
    expect(buttons()).toEqual(["Install · 14 MB"]);
  });

  it("never names the engine, a process, a port, a session or an internal id", () => {
    const states: WhatsAppInstall[] = [
      { phase: "idle", totalMb: 14 },
      { phase: "installing", step: "download", doneMb: 3, totalMb: 14 },
      { phase: "installing", step: "start", doneMb: 14, totalMb: 14 },
      { phase: "failed", reason: "download", totalMb: 14 },
      { phase: "failed", reason: "check", totalMb: 14 },
      { phase: "installed" },
    ];
    advanced.on = true;
    for (const state of states) {
      show(state);
      expect(text()).not.toMatch(/engine|sidecar|binary|process|session|\bJID\b|device id|\bport\b|server|whatsmeow|seira-wa/i);
    }
  });
});
