// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { SettingsNav, type NavProps } from "./SettingsNav";
import { modeName } from "./InterfaceModePicker";

vi.mock("./phone-status", () => ({ usePhonePlaceState: () => ({ kind: "none" }) }));
vi.mock("@/lib/interface-mode-core", async (original) => ({
  ...await original<typeof import("@/lib/interface-mode-core")>(),
  useInterfaceMode: () => "panel",
}));

describe("the View link in Settings", () => {
  it.each([false, true])("keeps the Panel label inside one full-width button (narrow %s)", (narrow) => {
    const host = document.createElement("div");
    const root = createRoot(host);
    const onView = vi.fn();
    const props: NavProps = {
      narrow, onView, pages: [], current: null, query: "", hits: [], keyHits: [],
      onQuery: vi.fn(), onOpen: vi.fn(), onHit: vi.fn(), onKey: vi.fn(), onClose: vi.fn(),
      place: { name: "Desktop", kind: "computer", color: null, named: false },
      ctx: {
        desktop: true, here: true, home: true, admin: true, advanced: true, cloud: false,
        team: false, client: false, places: false, plan: false, organization: false, environments: false,
        installations: false, skills: false, updatesConsent: false, weeklyUsage: false, glance: false, deskStrip: false,
      },
    };
    try {
      flushSync(() => root.render(createElement(SettingsNav, props)));
      expect(host.querySelector("[data-settings-mode-picker]")).toBeNull();
      const links = host.querySelectorAll<HTMLButtonElement>("button[data-settings-view-link]");
      expect(links).toHaveLength(1);
      const link = links[0]!;
      expect(link.classList.contains("w-full")).toBe(true);
      const labels = link.querySelectorAll("span.truncate");
      expect(labels).toHaveLength(2);
      expect(labels[0]!.classList.contains("min-w-0")).toBe(true);
      expect(labels[1]!.classList.contains("max-w-1/2")).toBe(true);
      expect(labels[1]!.textContent).toBe(modeName("panel"));
      link.click();
      expect(onView).toHaveBeenCalledOnce();
    } finally {
      flushSync(() => root.unmount());
    }
  });
});
