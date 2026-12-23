import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";

const on = vi.hoisted(() => ({ advanced: true, admin: true as boolean | null, here: false, cloudHome: false }));
vi.mock("@/state/store", () => ({ api: vi.fn(), useStore: () => ({ state: { config: { cloudHome: on.cloudHome } }, dispatch: vi.fn() }) }));
vi.mock("@/lib/interface-mode", async (original) => ({ ...(await original<object>()), useAdvancedMode: () => on.advanced }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => on.admin }));
vi.mock("@/lib/companion-bridge", async (original) => ({ ...(await original<object>()), pageIsThisComputer: () => on.here }));
import { EstatesOnServer } from "./GuidedTour";

const words = () => renderToStaticMarkup(createElement(EstatesOnServer));
beforeEach(() => {
  setLocale("en");
  vi.stubGlobal("window", {});
  Object.assign(on, { advanced: true, admin: true, here: false, cloudHome: false });
});
afterEach(() => vi.unstubAllGlobals());

it("points an admin of a self-hosted server to its Estates connection, and no one else", () => {
  expect(words()).toContain("Settings → Overview → Estates");
  for (const other of [{ advanced: false }, { admin: false }, { admin: null }, { here: true }, { cloudHome: true }]) {
    const before = { ...on };
    Object.assign(on, other);
    expect(words(), JSON.stringify(other)).toBe("");
    Object.assign(on, before);
  }
  vi.stubGlobal("window", { ogb: { remoteClient: { active: true } } });
  expect(words()).toBe("");
});
