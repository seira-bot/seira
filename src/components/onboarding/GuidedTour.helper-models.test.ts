import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";

const on = vi.hoisted(() => ({ advanced: true, helpers: true }));
vi.mock("@/state/store", () => ({ api: vi.fn(), useStore: () => ({ state: { config: { features: { subagentGroups: on.helpers } } }, dispatch: vi.fn() }) }));
vi.mock("@/lib/interface-mode", async (original) => ({ ...(await original<object>()), useAdvancedMode: () => on.advanced }));
import { HelperModelsHint } from "./GuidedTour";

it("names the models for helper tasks only in Advanced where helper tasks are on", () => {
  setLocale("en");
  const words = () => renderToStaticMarkup(createElement(HelperModelsHint));
  expect(words()).toContain("Settings → You and your bots → Models for helper tasks");
  on.advanced = false;
  expect(words()).toBe("");
  Object.assign(on, { advanced: true, helpers: false });
  expect(words()).toBe("");
});
