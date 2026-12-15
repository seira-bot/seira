// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { EngineLimit } from "@/lib/limit-resets";
import type { InstanceInfo } from "@/state/store";
import { SettingsProviderMark } from "../SettingsProviderMark";
import { AddProvider, weeklyUsage } from "./SettingsProviderTools";
import { readyProviders } from "./settings-providers";

function instance(instanceId: string, authenticated: boolean, driverKind = "claudeAgent"): InstanceInfo {
  return {
    instanceId, driverKind, displayName: instanceId, cliDefault: instanceId,
    snapshot: { state: "available", authenticated, account: { email: "user@example.com" } },
    models: { default: "standard", options: [] },
  };
}

const weekly: EngineLimit = {
  engine: "a", name: "A", driver: "claude", window: "weekly",
  usedPercent: 27, resetsAt: 9000, blocked: false,
};

it("counts each ready provider once and ignores signed-out and unavailable accounts", () => {
  const first = instance("a", false);
  const second = instance("b", true);
  const third = instance("c", true);
  const unavailable = instance("d", true, "kimiAgent");
  unavailable.snapshot.state = "unavailable";
  expect(readyProviders([first, second, third, unavailable])).toEqual([second]);
  expect(readyProviders([first, unavailable])).toEqual([]);
});

it("uses the reported weekly usage for this account, even when a shorter interval limits work", () => {
  const account = instance("a", true);
  const hourly: EngineLimit = { ...weekly, window: "5-hour", usedPercent: 96 };
  expect(weeklyUsage(account, [weekly], 1)).toEqual({ used: 27, resetsAt: 9000 });
  expect(weeklyUsage(account, [hourly], 1)).toBeNull();
  expect(weeklyUsage(account, [{ ...hourly, windows: [{ window: "weekly", usedPercent: 0, resetsAt: 8000 }] }], 1))
    .toEqual({ used: 0, resetsAt: 8000 });
});

it("omits unknown usage, expired limits and limits for another account", () => {
  const account = instance("a", true);
  expect(weeklyUsage(account, [], 1)).toBeNull();
  expect(weeklyUsage(account, [{ ...weekly, usedPercent: null }], 1)).toBeNull();
  expect(weeklyUsage(account, [weekly], 9000)).toBeNull();
  expect(weeklyUsage(account, [{ ...weekly, engine: "b" }], 1)).toBeNull();
  expect(weeklyUsage(account, [{ ...weekly, email: "other@example.com" }], 1)).toBeNull();
});

let host: HTMLDivElement;
let root: Root | undefined;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  host.remove();
  vi.unstubAllGlobals();
});

it("keeps an explicit provider icon when a native brand mark is available", async () => {
  const provider = instance("Claude", false);
  provider.icon = { kind: "preset", preset: "azure" };
  root = createRoot(host);
  await act(async () => root!.render(createElement(SettingsProviderMark, { instance: provider })));
  expect(host.querySelector("img[data-brand-mark]")).toBeNull();
  expect(host.querySelector("svg")).toBeTruthy();
});

it.each(["z.ai", "GLM", "zai-coding-plan"])("finds the plan by %s even with no other providers to add", async (query) => {
  const onPick = vi.fn();
  const onAddGlm = vi.fn();
  root = createRoot(host);
  await act(async () => root!.render(createElement(AddProvider, {
    providers: [], titleOf: (provider) => provider.displayName, onPick, onAddGlm,
  })));
  await act(async () => host.querySelector<HTMLButtonElement>("[data-add-provider]")!.click());
  const search = document.querySelector<HTMLInputElement>('[data-settings-dialog] input[type="search"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, query);
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(document.querySelector('[data-settings-dialog] [role="status"]')).toBeNull();
  const plan = document.querySelector<HTMLButtonElement>("[data-settings-dialog] [data-settings-rows] > button")!;
  expect(plan.textContent).toContain("Z.ai GLM Coding Plan");
  await act(async () => plan.click());
  expect(onAddGlm).toHaveBeenCalledOnce();
  expect(onPick).not.toHaveBeenCalled();
  expect(document.querySelector("[data-settings-dialog]")).toBeNull();
});

it("opens setup only for the selected provider and lets Escape dismiss the picker", async () => {
  const providers = [instance("Claude", false), instance("Codex", false, "codex")];
  const onPick = vi.fn();
  root = createRoot(host);
  await act(async () => root!.render(createElement(AddProvider, {
    providers, titleOf: (provider) => provider.displayName, onPick,
  })));
  const open = host.querySelector<HTMLButtonElement>("[data-add-provider]")!;
  open.focus();
  await act(async () => open.click());
  expect(document.activeElement?.tagName).toBe("INPUT");
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })); });
  expect(onPick).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(open);
  await act(async () => open.click());
  const choose = document.querySelectorAll<HTMLButtonElement>("[data-settings-dialog] [data-settings-rows] > button");
  expect(choose).toHaveLength(2);
  expect([...choose].map((row) => row.querySelector("img")?.dataset.brandMark)).toEqual(["claude", "codex"]);
  await act(async () => choose[1]!.click());
  expect(onPick).toHaveBeenCalledWith(providers[1]);
  expect(document.querySelector("[data-settings-dialog]")).toBeNull();
});
