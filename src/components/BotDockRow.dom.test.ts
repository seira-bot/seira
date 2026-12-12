// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));

const stored = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, String(value)),
  removeItem: (key: string) => void stored.delete(key) });
const { BotDockRow } = await import("./AppSettingsRows");
const { BOT_DOCK_KEY, setBotDock } = await import("@/lib/sidebar-preferences");
const { setLocale, t } = await import("@/lib/i18n");

let host: HTMLDivElement;
let root: Root;
const toggle = () => host.querySelector<HTMLButtonElement>('button[role="switch"]')!;

beforeEach(() => {
  setLocale("en");
  stored.clear();
  setBotDock(false);
  stored.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  flushSync(() => root.render(createElement(BotDockRow)));
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

describe("the pinned bots on the right setting", () => {
  it("is off until the person turns it on, and says what the strip needs", () => {
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    expect(toggle().getAttribute("aria-label")).toBe(t("settings.botDock.title"));
    expect(host.textContent).toContain(t("settings.botDock.short"));
    expect(t("settings.botDock.short")).toMatch(/pin a bot/i);
    expect(stored.has(BOT_DOCK_KEY)).toBe(false);
  });

  it("writes the choice on this device and turns it off again", () => {
    flushSync(() => toggle().click());
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    expect(stored.get(BOT_DOCK_KEY)).toBe("true");
    flushSync(() => toggle().click());
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    expect(stored.get(BOT_DOCK_KEY)).toBe("false");
  });
});
