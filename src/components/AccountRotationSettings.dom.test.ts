// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ConfigStatus, InstanceInfo } from "@/state/store";
import { setLocale } from "@/lib/i18n";

const fixture = vi.hoisted(() => ({ state: { instances: [] as InstanceInfo[], config: {} as Record<string, unknown> }, sent: [] as unknown[] }));
vi.mock("@/state/store", () => ({
  useStore: () => ({ state: fixture.state, dispatch: (action: { config: ConfigStatus }) => { fixture.state = { ...fixture.state, config: { ...action.config } }; } }),
  api: async (_path: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as Record<string, unknown>;
    fixture.sent.push(body);
    return body;
  },
}));
import { AccountRotationSettings } from "./AccountRotationSettings";
import { SettingsLook } from "./SettingsPrimitives";

const account = (instanceId: string, driverKind: string, access: InstanceInfo["access"] = "subscription") =>
  ({ instanceId, driverKind, displayName: instanceId, access, snapshot: { state: "available", authenticated: true }, models: { default: "m", options: [] } }) as unknown as InstanceInfo;

let container: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  fixture.state = { instances: [account("Claude", "claudeAgent"), account("Claude work", "claudeAgent"), account("Claude key", "claudeAgent", "api"), account("ChatGPT", "codex"),
    account("ChatGPT endpoint", "codex", "custom"), { ...account("Company Claude", "claudeAgent"), managed: { organizationId: "o", organizationName: "Org" } }], config: {} };
  fixture.sent = [];
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

const render = async () => { await act(async () => { root.render(createElement(SettingsLook.Provider, { value: true }, createElement(AccountRotationSettings))); }); };
const click = async (target: Element | null | undefined) => { expect(target).toBeTruthy(); await act(async () => { (target as HTMLElement).click(); }); };
const toggle = () => container.querySelector("#account-rotation-enabled")!;
const dialog = () => document.querySelector("[role=alertdialog]");
const button = (label: string) => [...dialog()!.querySelectorAll("button")].find((item) => item.textContent === label)!;

it("turns on only after the person agrees to the warning, and off with one click", async () => {
  await render();
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  expect(container.textContent).toContain("Experimental");
  await click(toggle());
  expect(fixture.sent).toEqual([]);
  expect(dialog()!.textContent).toContain("The provider can limit or close your accounts.");
  expect(dialog()!.textContent).toContain("For Claude, all accounts that take turns can be affected, and Anthropic can act without notice.");
  expect(button("Turn on").disabled).toBe(true);
  await click(button("Keep off"));
  expect([dialog(), fixture.sent]).toEqual([null, []]);

  await click(toggle());
  await click(dialog()!.querySelector("#account-rotation-agree"));
  await click(button("Turn on"));
  expect(fixture.sent).toEqual([{ accountRotation: { enabled: true, accepted: 1 } }]);
  await render();
  expect(toggle().getAttribute("aria-checked")).toBe("true");
  expect(container.textContent).toContain("Accounts that take turns: Claude, Claude work");
  await click(toggle());
  expect(fixture.sent[1]).toEqual({ accountRotation: { enabled: false } });
});

it("shows it as off when the agreed warning was another version", async () => {
  fixture.state.config = { accountRotation: { enabled: true, accepted: 0 } };
  await render();
  expect(toggle().getAttribute("aria-checked")).toBe("false");
});
