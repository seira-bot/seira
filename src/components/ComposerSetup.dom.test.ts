// @vitest-environment happy-dom
// One chip and one panel for where a bot works in a chat and when it asks first.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, InstanceInfo, Message } from "@/state/store";
import type { ApprovalMode } from "../../shared/approval-mode";

const fixture = vi.hoisted(() => ({ advanced: false, computerMcp: true, localReason: undefined as string | undefined, config: {} as Record<string, unknown> }));
vi.mock("@/lib/interface-mode", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/interface-mode")>(), useAdvancedMode: () => fixture.advanced }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    useStore: () => ({
      state: {
        ...original.initialState,
        config: { ...original.initialState.config, features: { browser: true }, browserEngine: { kind: "engine" }, ...fixture.config },
        instances: [{
          instanceId: "test", driverKind: "claudeAgent", displayName: "Claude", snapshot: { state: "available" },
          capabilities: { computerMcp: fixture.computerMcp, browserMcp: true },
        } as InstanceInfo],
      },
      dispatch: vi.fn(),
    }),
  };
});
vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({
    capabilities: {
      dictation: { available: false },
      host: { packaged: true, platform: "darwin" },
      localComputer: fixture.localReason
        ? { available: false, support: "unsupported", enabled: false, status: "unavailable", reasonCode: fixture.localReason }
        : { available: true, support: "supported", enabled: true, status: "enabled" },
    },
    ready: true,
  }),
}));

import { ComposerSetup, ComposerSetupSheet, type ComposerSetupProps } from "./ComposerSetup";

const bot = {
  id: "bot", threadId: "thread", name: "Rio", title: "", description: "", color: "green", notifications: true,
  unread: false, busy: false, messages: [], computer: undefined, modelSelection: { instanceId: "test", model: "fable" },
} as Bot;
const access = (approvalMode: ApprovalMode, onSelect = vi.fn(), more: Partial<NonNullable<ComposerSetupProps["approval"]>> = {}) => ({
  approvalMode, autoApprove: false, driverKind: "claudeAgent", providerName: "Claude", trustedModesAvailable: true, onSelect, ...more,
}) as NonNullable<ComposerSetupProps["approval"]>;

let host: HTMLDivElement;
let root: Root;
const render = (props: Partial<ComposerSetupProps> = {}) => flushSync(() => root.render(createElement(ComposerSetup, { bot, onPin: vi.fn(), approval: access("ask"), defaultApproval: "full", ...props })));
const chip = () => host.querySelector<HTMLButtonElement>("[data-composer-setup]")!;
const panel = () => document.querySelector<HTMLElement>("[data-setup-panel]");
const click = (element: Element | null | undefined) => { if (!element) throw new Error("nothing to click"); flushSync(() => (element as HTMLElement).click()); };
const option = (value: string) => panel()!.querySelector<HTMLButtonElement>(`[data-setup-option="${value}"]`);
const places = () => [...panel()!.querySelectorAll<HTMLElement>('[data-setup-option^="place:"]')].map((row) => row.dataset.setupOption!.slice(6));
const chosen = () => [...panel()!.querySelectorAll<HTMLElement>('[role="radio"][aria-checked="true"]')].map((row) => row.dataset.setupOption);
const key = (element: Element, name: string) => flushSync(() => { element.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });

beforeEach(() => {
  Object.assign(fixture, { advanced: false, computerMcp: true, localReason: undefined, config: {} });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => { flushSync(() => root.unmount()); document.body.innerHTML = ""; });

describe("the setup chip", () => {
  it("says where the bot works and when it asks, in its words and its name", () => {
    render({ task: { surface: "browser" } });
    expect(chip().textContent).toBe("BrowserAsk every time");
    expect(chip().getAttribute("aria-label")).toBe("How Rio works in this chat: Browser, Ask every time");
    expect(chip().getAttribute("aria-expanded")).toBe("false");
    expect(panel()).toBeNull();
  });

  it("is not drawn for a chat with neither choice", () => {
    render({ onPin: undefined, approval: undefined });
    expect(chip()).toBeNull();
  });

  it("opens the panel and closes on Escape, with the focus back on the chip", () => {
    render();
    click(chip());
    expect(panel()!.getAttribute("aria-label")).toBe("How Rio works in this chat");
    expect(document.activeElement).toBe(panel());
    key(panel()!, "Escape");
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(chip());
  });
});

describe("where the bot works", () => {
  it("follows the bot until the person pins a place, also when Auto picked one", () => {
    const onPin = vi.fn();
    render({ onPin, task: { surface: "browser", surfaceAuto: true } });
    click(chip());
    expect(places()).toEqual(["follow", "browser", "cloud", "vm", "local"]);
    expect(option("place:follow")!.textContent).toContain("Choose for me");
    expect(chosen()).toContain("place:follow");
    click(option("place:browser"));
    expect(onPin).toHaveBeenCalledWith("browser");
    render({ onPin, task: { surface: "browser" } });
    expect(chosen()).toContain("place:browser");
    click(option("place:follow"));
    expect(onPin).toHaveBeenLastCalledWith(null);
  });

  it("names the bot's own place when the bot has one", () => {
    render({ bot: { ...bot, computer: "local" } });
    click(chip());
    expect(option("place:follow")!.textContent).toBe("Follow this bot's settingCurrently This computer");
  });

  it("leaves This computer out on another server's page", () => {
    fixture.localReason = "remote-server";
    render();
    click(chip());
    expect(places()).toEqual(["follow", "browser", "cloud", "vm"]);
  });

  it("greys out a place that the model can't use, and says why", () => {
    fixture.computerMcp = false;
    render();
    click(chip());
    expect(option("place:cloud")!.disabled).toBe(true);
    expect(option("place:cloud")!.textContent).toContain("Not with this model");
    expect(option("place:cloud")!.title).toContain("can't use a desktop");
  });

  it("locks the places while the bot works, and leaves the access levels open", () => {
    const onPin = vi.fn(), onSelect = vi.fn();
    render({ bot: { ...bot, busy: true }, onPin, approval: access("ask", onSelect), task: { surface: "browser" } });
    click(chip());
    expect(panel()!.querySelector('[role="status"]')!.textContent).toBe("Rio is working. You can change where it works when it is done.");
    expect([...panel()!.querySelectorAll<HTMLButtonElement>('[data-setup-option^="place:"]')].every((row) => row.disabled)).toBe(true);
    expect(panel()!.textContent).toContain("A new access level starts with the next step");
    click(option("access:full"));
    expect(onSelect).toHaveBeenCalledWith("full");
    expect(onPin).not.toHaveBeenCalled();
  });
});

describe("when the bot asks first", () => {
  it("lists the levels with what each one does", () => {
    const onSelect = vi.fn();
    render({ approval: access("auto", onSelect) });
    click(chip());
    const levels = [...panel()!.querySelectorAll('[data-setup-option^="access:"]')].map((row) => row.textContent);
    expect(levels).toEqual([
      "Ask every timeBefore commands and file changes",
      "Edit files freelyAsks before anything else",
      "Ask when it mattersThe AI's own review lets routine steps and web search go ahead, and asks about the rest",
      "Full accessNever asks. Highest risk",
    ]);
    expect(chosen()).toContain("access:auto");
    click(option("access:edits"));
    expect(onSelect).toHaveBeenCalledWith("edits");
  });

  it("closes for a level that needs a confirm dialog, so the dialog is not behind it", () => {
    const onSelect = vi.fn();
    render({ approval: access("ask", onSelect, { confirmsFirst: (mode) => mode === "auto" }) });
    click(chip());
    click(option("access:edits"));
    expect(panel()).not.toBeNull();
    click(option("access:auto"));
    expect(panel()).toBeNull();
    expect(onSelect).toHaveBeenLastCalledWith("auto");
  });

  it("moves between the choices of one column with the arrow keys", () => {
    render();
    click(chip());
    option("access:ask")!.focus();
    key(option("access:ask")!, "ArrowDown");
    expect(document.activeElement).toBe(option("access:edits"));
    key(option("access:edits")!, "ArrowUp");
    key(option("access:ask")!, "ArrowUp");
    expect(document.activeElement).toBe(option("access:full"));
  });

  it("opens the command allowlist where this chat has one", () => {
    const manage = vi.fn();
    render({ approval: access("ask", vi.fn(), { onManageCommandAllowlist: manage }) });
    click(chip());
    click(panel()!.querySelector("[data-setup-allowlist]"));
    expect(manage).toHaveBeenCalledOnce();
    expect(panel()).toBeNull();
  });
});

describe("the foot of the panel", () => {
  it("goes back to the bot's own place and level, only where this chat differs", () => {
    const onPin = vi.fn(), onSelect = vi.fn();
    const back = () => panel()!.querySelector<HTMLButtonElement>("[data-setup-defaults]")!;
    render({ onPin, approval: access("full", onSelect) });
    click(chip());
    expect(back().disabled).toBe(true);
    render({ onPin, approval: access("ask", onSelect), task: { surface: "vm" } });
    expect(back().title, "says which level one click brings back").toContain("Full access");
    click(back());
    expect(onPin).toHaveBeenCalledWith(null);
    expect(onSelect).toHaveBeenCalledWith("full");
    render({ approval: access("ask", onSelect, { trustedModesAvailable: false }), defaultApproval: "custom" });
    expect(back().disabled, "a default that can't be set from here").toBe(true);
  });

  it("holds how full the chat is, with the two ways to make room", () => {
    const messages = [{ id: "a", at: 1, role: "user", kind: "text", text: "hi" }, { id: "b", at: 2, role: "bot", kind: "text", text: "hello" }] as Message[];
    const tasks = [{ threadId: "thread", usage: { input: 0, output: 0, costUsd: null, turns: 1, context: { tokens: 84_000, window: 200_000 } } }] as unknown as Bot["tasks"];
    render();
    click(chip());
    expect(panel()!.querySelector("[data-setup-room]")).toBeNull();
    render({ bot: { ...bot, messages, tasks } });
    const row = panel()!.querySelector("[data-setup-room]")!;
    expect(row.textContent).toBe("Chat 42% full");
    click(row);
    expect(panel()!.textContent).toContain("This chat is 42% full");
    expect(panel()!.querySelector("[data-context-compact]")!.textContent).toBe("Summarize");
    expect(panel()!.querySelector("[data-context-fresh]")!.textContent).toBe("Start fresh");
    key(panel()!, "Escape");
    expect(panel()!.querySelector("[data-setup-option]")).not.toBeNull();
  });
});

describe("the phone's sheet", () => {
  it("holds the same choices and closes on a tap outside", () => {
    const onClose = vi.fn();
    flushSync(() => root.render(createElement(ComposerSetupSheet, { bot, onPin: vi.fn(), approval: access("ask"), defaultApproval: "full", onClose })));
    expect(places()).toContain("browser");
    expect(option("access:full")).not.toBeNull();
    click(document.querySelector("[data-setup-scrim]"));
    expect(onClose).toHaveBeenCalled();
  });
});
