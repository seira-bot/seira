import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";
import { en } from "@/locales";
import { SETTINGS_PLACES, type SettingsPlace } from "../../../shared/settings-places";
import { SETTINGS_INDEX, SETTINGS_PAGES } from "./settings-index";
import { buildSettingsPlaces, settingsPlacesFile } from "./settings-places";

describe("the places bots cite", () => {
  it("are written out as Settings' own index reads in English (node --experimental-strip-types scripts/gen-settings-places.ts)", () => {
    expect(readFileSync(new URL("../../../shared/settings-places.ts", import.meta.url), "utf8")).toBe(settingsPlacesFile(en));
  });

  it("hold every page and every row search can open, each once", () => {
    const ids = buildSettingsPlaces(en).map((place) => place.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual([...SETTINGS_PAGES.map((page) => `page:${page.id}`), ...SETTINGS_INDEX.map((entry) => entry.id), "sidebar"]);
  });

  it("name a row by its page, its section and its own label, and say where Simple mode shows it", () => {
    const place = (id: string) => (SETTINGS_PLACES as readonly SettingsPlace[]).find((one) => one.id === id);
    expect(place("keys")).toMatchObject({ path: "Settings → AI → Other services" });
    expect(place("wifi")).toMatchObject({ path: "Settings → Phone & devices → How your phone reaches this computer → Same Wi-Fi", only: "the desktop app, on this computer's own page" });
    expect(place("language")?.path).toBe("Settings → General → Language");
    expect(place("language")?.advanced).toBeUndefined();
    expect(place("advanced-mode")?.path).toBe("Settings → Appearance → View");
    expect(place("this-week")).toMatchObject({ path: "Settings → Plan & billing → This week", only: expect.stringContaining("desktop app") });
    expect(place("members")?.only).toContain("while sharing is on");
    expect(place("bot-access")?.only).toBe("a team, for admins");
    expect(place("sidebar-color")?.path).toBe("Settings → Overview → Sidebar → Sidebar color");
    expect(place("approval-history")?.path).toBe("Settings → Data → Approval history");
    expect(place("cleanup")?.path).toBe("Settings → Data → Event log cleanup");
    expect(place("apps")?.path).toMatch(/^the Apps panel/);
  });
});
