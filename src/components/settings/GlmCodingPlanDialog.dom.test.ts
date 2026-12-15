// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { GlmCodingPlanDialog } from "./GlmCodingPlanDialog";

const { api, dispatch } = vi.hoisted(() => ({ api: vi.fn(), dispatch: vi.fn() }));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(), api, useStore: () => ({ dispatch }),
}));

let host: HTMLDivElement, root: Root;
const close = vi.fn();
const save = () => document.querySelector<HTMLButtonElement>('button[type="submit"]')!;
const key = () => document.querySelector<HTMLInputElement>('input[type="password"]')!;

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(GlmCodingPlanDialog, { onClose: close })));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

async function enter(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(key(), value);
    key().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("requires a plan key and warns about standard billing before saving", async () => {
  expect(document.activeElement).toBe(key());
  expect(document.querySelectorAll("input")).toHaveLength(1);
  expect(document.body.textContent).toContain("Standard API key");
  expect(document.querySelectorAll('a[href^="https://z.ai/manage-apikey/"]')).toHaveLength(2);
  await enter("   ");
  expect(save().disabled).toBe(true);
  await enter("invalid key");
  await act(async () => save().click());
  expect(document.querySelector('[role="alert"]')).toBeTruthy();
  expect(api).not.toHaveBeenCalled();
});

it.each(["available", "unavailable"])("saves only the preset and key when Claude Code is %s", async (state) => {
  const instances = [{ instanceId: "fixture", snapshot: { state } }];
  api.mockResolvedValue({ instanceId: "fixture", instances });
  await enter(" fixture-key ");
  await act(async () => save().click());
  expect(api).toHaveBeenCalledWith("/api/instances/claude-endpoint", {
    method: "POST", body: JSON.stringify({ preset: "zai-coding-plan", token: "fixture-key" }),
  });
  expect(dispatch).toHaveBeenCalledWith({ type: "instances", instances });
  expect(key()).toBeNull();
  expect(document.body.textContent).not.toContain("fixture-key");
  expect(document.querySelector('[role="status"]')?.textContent).toContain(state === "available" ? "Send a message" : "Set up Claude Code");
  expect(document.activeElement?.textContent).toBe("Done");
  await act(async () => document.querySelector<HTMLButtonElement>("[data-autofocus]")!.click());
  expect(close).toHaveBeenCalledOnce();
});

it("keeps a failed save editable and hides the server response", async () => {
  api.mockRejectedValue(new Error("fixture-key"));
  await enter("fixture-key");
  await act(async () => save().click());
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("Could not save");
  expect(document.body.textContent).not.toContain("fixture-key");
  expect(key().disabled).toBe(false);
  expect(dispatch).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
});
