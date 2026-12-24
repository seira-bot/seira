// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InstanceInfo } from "@/state/store";
import { setLocale } from "@/lib/i18n";
import type { HelperModel } from "@/lib/helper-models";

const fixture = vi.hoisted(() => ({
  state: { instances: [] as unknown[], hiddenInstances: [] as unknown[], config: {} as Record<string, unknown> },
  models: [] as unknown[], sent: [] as unknown[], actions: [] as unknown[], admin: true,
  read: null as Error | null, save: null as Error | null, list: null as Error | null, held: null as Promise<void> | null,
}));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.admin }));
vi.mock("@/state/store", () => {
  const refreshInstances = vi.fn(async () => { if (fixture.list) throw fixture.list; });
  return {
    useStore: () => ({ state: fixture.state, dispatch: (action: unknown) => { fixture.actions.push(action); }, refreshInstances }),
    api: async (path: string, init?: { method?: string; body: string }) => {
      if (path !== "/api/subagent-groups/models") throw new Error(`unexpected ${path}`);
      if (init?.method !== "PUT") {
        if (fixture.read) throw fixture.read;
        return { models: fixture.models };
      }
      const { models } = JSON.parse(init.body) as { models: unknown[] };
      fixture.sent.push(models);
      await fixture.held;
      if (fixture.save) throw fixture.save;
      fixture.models = models;
      return { models };
    },
  };
});
import { HelperModelsSettings } from "./HelperModelsSettings";
import { SettingsLook } from "./SettingsPrimitives";

const provider = (instanceId: string, displayName: string, models: string[], extra: Partial<InstanceInfo> = {}) => ({
  instanceId, displayName, driverKind: "claudeAgent", access: "subscription", snapshot: { state: "available", authenticated: true },
  models: { default: models[0] ?? "", options: models.map((id) => ({ id, label: `Name of ${id}` })) }, ...extra,
}) as unknown as InstanceInfo;

let container: HTMLDivElement, root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  Object.assign(fixture, {
    state: { instances: [provider("claude", "Claude", ["big", "small"]), provider("codex", "ChatGPT", ["fast"])], hiddenInstances: [], config: { features: { subagentGroups: true } } },
    models: [], sent: [], actions: [], admin: true, read: null, save: null, list: null, held: null,
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

const render = async (models: HelperModel[] = []) => {
  fixture.models = models;
  await act(async () => { root.render(createElement(SettingsLook.Provider, { value: true }, createElement(HelperModelsSettings))); });
};
const click = async (target: Element | null | undefined) => { expect(target).toBeTruthy(); await act(async () => { (target as HTMLElement).click(); }); };
const row = (id: string) => container.querySelector(`[data-settings-disclosure="helper-models-${id}"] button`)!;
const box = (id: string, label: string) => {
  const line = [...container.querySelectorAll(`[data-helper-models-of="${id}"] label`)].find((item) => item.textContent!.startsWith(label));
  return line?.querySelector("input") ?? null;
};
const saveButton = () => container.querySelector<HTMLButtonElement>("[data-helper-models-save]")!;
const canSave = () => saveButton().getAttribute("aria-disabled") === "false";
const button = (label: string) => [...container.querySelectorAll("button")].find((item) => item.textContent === label);
const TAKES_BACK = "Saving ends the helper tasks that run on a model you took back";

describe("the models a person allows for helper tasks", () => {
  it("shows only where helper tasks are on", async () => {
    fixture.state.config = {};
    await render();
    expect(container.textContent).toBe("");
  });

  it("starts with nothing allowed, says so, and says what the choice does", async () => {
    await render();
    expect(container.querySelector("[data-helper-models-none]")?.textContent).toBe("No model is allowed yet, so bots can't run helper tasks for you.");
    expect(container.textContent).toContain("counts for the person who approved the tasks");
    expect([row("claude"), row("codex")].map((item) => item.textContent)).toEqual(["ClaudeNot allowed", "ChatGPTNot allowed"]);
    expect(canSave()).toBe(false);
    await click(saveButton());
    expect(fixture.sent).toEqual([]);
  });

  it("allows all models of one provider", async () => {
    await render();
    await click(row("claude"));
    expect(row("claude").getAttribute("aria-expanded")).toBe("true");
    await click(box("claude", "All models"));
    expect(box("claude", "Name of big")).toBeNull();
    expect(container.textContent).not.toContain(TAKES_BACK);
    await click(saveButton());
    expect(fixture.sent).toEqual([[{ instanceId: "claude" }]]);
    expect(row("claude").textContent).toBe("ClaudeAll models");
    expect(container.querySelector("[data-helper-models-none]")).toBeNull();
    expect(container.textContent).toContain("Saved");
    expect(canSave()).toBe(false);
  });

  it("allows one model of a provider", async () => {
    await render();
    await click(row("claude"));
    await click(box("claude", "Name of small"));
    expect(row("claude").textContent).toBe("Claude1 model");
    await click(saveButton());
    expect(fixture.sent).toEqual([[{ instanceId: "claude", model: "small" }]]);
  });

  it("warns before the save that a model taken back ends its tasks, and forgets the change on Discard", async () => {
    await render([{ instanceId: "claude" }, { instanceId: "codex", model: "fast" }]);
    expect(container.textContent).not.toContain(TAKES_BACK);
    await click(row("claude"));
    await click(box("claude", "All models"));
    await click(box("claude", "Name of big"));
    expect(container.textContent).toContain(TAKES_BACK);
    expect(fixture.sent).toEqual([]);
    await click(button("Discard"));
    expect(container.textContent).not.toContain(TAKES_BACK);
    expect(row("claude").textContent).toBe("ClaudeAll models");
    await click(row("codex"));
    await click(box("codex", "Name of fast"));
    await click(saveButton());
    expect(fixture.sent).toEqual([[{ instanceId: "claude" }]]);
  });

  it("shows a provider that was removed, and takes it out", async () => {
    await render([{ instanceId: "gone", model: "old" }, { instanceId: "codex" }]);
    expect(container.textContent).toContain("Removed AI provider");
    await click(container.querySelector('[data-helper-provider-removed="gone"]'));
    expect(container.textContent).not.toContain("Removed AI provider");
    expect(container.textContent).not.toContain(TAKES_BACK);
    expect(document.activeElement).toBe(saveButton());
    await click(saveButton());
    expect(fixture.sent).toEqual([[{ instanceId: "codex" }]]);
  });

  it("does not call a hidden or signed-out provider removed, and keeps a model that is not offered now", async () => {
    fixture.state.hiddenInstances = [provider("hidden", "Hidden AI", ["one"])];
    fixture.state.instances.push(provider("off", "Signed out AI", [], { snapshot: { state: "unavailable" } }));
    await render([{ instanceId: "hidden" }, { instanceId: "off", model: "lost" }]);
    expect(container.textContent).not.toContain("Removed");
    expect(row("hidden").textContent).toBe("Hidden AIAll models");
    await click(row("off"));
    expect(box("off", "lost")?.checked).toBe(true);
    expect(container.textContent).toContain("This provider doesn't offer it now.");
  });

  it("keeps what was picked when the save fails, and sends it again", async () => {
    fixture.save = new Error("offline");
    await render();
    await click(row("claude"));
    await click(box("claude", "Name of big"));
    await click(saveButton());
    expect(container.querySelector("[role=alert]")?.textContent).toBe("Couldn't save. Your choice is still here. Try again.");
    expect(box("claude", "Name of big")?.checked).toBe(true);
    expect(row("claude").textContent).toBe("Claude1 model");
    fixture.save = null;
    await click(saveButton());
    expect(fixture.sent).toEqual([[{ instanceId: "claude", model: "big" }], [{ instanceId: "claude", model: "big" }]]);
    expect(container.querySelector("[role=alert]")).toBeNull();
  });

  it("keeps a pick made while a save is on its way", async () => {
    let finish = () => {};
    fixture.held = new Promise((resolve) => { finish = resolve; });
    await render();
    await click(row("claude"));
    await click(box("claude", "Name of big"));
    await click(saveButton());
    expect(container.textContent).toContain("Saving…");
    await click(box("claude", "Name of small"));
    await act(async () => finish());
    expect(row("claude").textContent).toBe("Claude2 models");
    expect(canSave()).toBe(true);
  });

  it.each(["read", "list"] as const)("shows a failed %s with a retry, and nothing to save over the choice", async (part) => {
    fixture[part] = new Error("offline");
    await render([{ instanceId: "claude" }]);
    expect(container.querySelector("[role=alert]")?.textContent).toContain("Couldn't load the models you allow.");
    expect(saveButton()).toBeNull();
    fixture[part] = null;
    await click(button("Try again"));
    expect(row("claude").textContent).toBe("ClaudeAll models");
  });

  it("searches a long list, and stops a choice longer than the server keeps", async () => {
    fixture.state.instances = [provider("many", "Router", Array.from({ length: 220 }, (_, index) => `m${index}`))];
    await render(Array.from({ length: 200 }, (_, index) => ({ instanceId: "many", model: `m${index}` })));
    await click(row("many"));
    const search = container.querySelector<HTMLInputElement>("input[type=search]")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "m219");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.querySelectorAll('[data-helper-models-of="many"] input[type=checkbox]')).toHaveLength(2);
    await click(box("many", "Name of m219"));
    expect(container.textContent).toContain("You can choose at most 200 models.");
    expect(canSave()).toBe(false);
  });

  it("sends an admin to the providers when none is set up, and nobody else", async () => {
    fixture.state.instances = [];
    await render();
    expect(container.textContent).toContain("No AI provider is set up here yet.");
    await click(button("Open Providers"));
    expect(fixture.actions).toEqual([{ type: "toggleAppSettings", open: true, section: "engines" }]);
    fixture.admin = false;
    await act(async () => root.render(null));
    await render();
    expect(button("Open Providers")).toBeUndefined();
  });
});
