import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";

const on = vi.hoisted(() => ({ admin: true as boolean | null, here: false, cloudHome: false }));
vi.mock("@/state/store", () => ({ api: vi.fn(), useStore: () => ({ state: { config: { cloudHome: on.cloudHome } }, dispatch: vi.fn() }) }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => on.admin }));
vi.mock("@/lib/companion-bridge", async (original) => ({ ...(await original<object>()), pageIsThisComputer: () => on.here }));
import { SiteCopyToServer } from "./GuidedTour";

const words = () => renderToStaticMarkup(createElement(SiteCopyToServer));
const page = (protocol: string, more = {}) => vi.stubGlobal("window", { location: { protocol }, ...more });
beforeEach(() => {
  setLocale("en");
  page("https:");
  Object.assign(on, { admin: true, here: false, cloudHome: false });
});
afterEach(() => vi.unstubAllGlobals());

it("shows an admin of a self-hosted server how to copy signed-in sites to it, and that the new browser can't take them yet", () => {
  expect(words()).toContain("choose Copy signed-in sites");
  expect(words()).toContain("First turn off New browser here, in Settings → Desktops &amp; browser in Advanced mode: it can&#x27;t take copied sign-ins yet.");
  for (const other of [{ admin: false }, { admin: null }, { here: true }, { cloudHome: true }]) {
    const before = { ...on };
    Object.assign(on, other);
    expect(words(), JSON.stringify(other)).toBe("");
    Object.assign(on, before);
  }
  page("http:");
  expect(words(), "a copy needs HTTPS").toBe("");
  page("https:", { ogb: { remoteClient: { active: true } } });
  expect(words()).toBe("");
});
