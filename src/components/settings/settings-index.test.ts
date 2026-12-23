import { beforeEach, describe, expect, it } from "vitest";
import { setLocale, t } from "@/lib/i18n";
import { en } from "@/locales";
import type { AppSettingsSection } from "@/state/store";
import {
  ADVANCED_PAGES, LEGACY_SETTINGS, SETTINGS_INDEX, SETTINGS_PAGES, fullContext, needsAdvanced, resolveSettingsTarget, searchSettings, visiblePages,
  type SettingsContext,
} from "./settings-index";

beforeEach(() => setLocale("en"));

const ids = (ctx: SettingsContext) => visiblePages(ctx).map((page) => page.id);
const PLACE_PAGES = ["overview", "phone", "ai", "bots", "desktops", "vault", "usage", "transfer", "data"];
const find = (query: string, ctx: SettingsContext = fullContext()) => searchSettings(query, ctx, (entry) => t(entry.labelKey), (page) => t(page.labelKey));
const first = (query: string, ctx?: SettingsContext) => find(query, ctx)[0]?.entry;

const PEOPLE = {
  "local only": fullContext(),
  "This computer, with My Cloud": fullContext({ places: true }),
  "My Cloud's page in the desktop window": fullContext({ here: false, cloud: true, places: true }),
  "My Cloud in a browser (owner)": fullContext({ desktop: false, here: false, cloud: true, environments: false }),
  "a team member": fullContext({ desktop: false, here: false, cloud: true, team: true, admin: false, plan: false, environments: false }),
  "a team admin": fullContext({ desktop: false, here: false, cloud: true, team: true, admin: true, plan: false, environments: false }),
};

describe("the pages", () => {
  it("omits native desktop controls and app connectors for the Store server", () => {
    const store = fullContext({ macAppStore: true });
    expect(ids(store)).toContain("ai");
    expect(ids(store)).not.toContain("desktops");
    expect(find("apps", store).some(({ entry }) => entry.jump === "apps")).toBe(false);
    expect(find("browser", store).some(({ entry }) => entry.page === "desktops")).toBe(false);
    expect(first("api keys", store)?.page).toBe("ai");
  });

  it("lists the place's pages, then Your account, then This app, in one fixed order", () => {
    expect(ids(fullContext())).toEqual([...PLACE_PAGES, "people", "account", "plan", "general", "appearance", "app"]);
  });

  it.each(Object.entries(PEOPLE))("keeps the same place pages, in the same order, for %s", (who, ctx) => {
    const expected = who === "a team member" ? PLACE_PAGES.filter((id) => !["ai", "desktops", "usage", "transfer"].includes(id)) : PLACE_PAGES;
    expect(ids(ctx).filter((id) => PLACE_PAGES.includes(id))).toEqual(expected);
  });

  it.each(["local only", "This computer, with My Cloud", "My Cloud's page in the desktop window", "My Cloud in a browser (owner)"] as const)(
    "shows General in Simple for %s", (who) => {
      expect(ids({ ...PEOPLE[who], advanced: false })).toEqual(["overview", "phone", "ai", "vault", "transfer", "account", "plan", "general", "appearance", "app"]);
    });

  it("is shorter in Simple: the Advanced pages come back in Advanced, in place", () => {
    const simple = ids(fullContext({ advanced: false }));
    for (const page of ADVANCED_PAGES) expect(simple).not.toContain(page);
    expect(ids(fullContext()).filter((id) => simple.includes(id))).toEqual(simple);
  });

  it("lands on the block a request names on a page, and requests advanced controls when that block needs it", () => {
    expect(resolveSettingsTarget("ai", fullContext(), "ai-pool")).toEqual({ page: "ai", anchor: "ai-pool" });
    expect(resolveSettingsTarget("ai", fullContext({ advanced: false }), "routing")).toEqual({ page: "ai", anchor: "routing", advanced: true });
    expect(resolveSettingsTarget("ai", fullContext(), null)).toEqual({ page: "ai" });
    expect(resolveSettingsTarget("people", fullContext({ team: false, admin: false }), "bot-access")).toMatchObject({ page: "overview", missing: "people" });
  });

  it("requests extra controls for a link, a notice or a search hit that asks for an Advanced page or row from Simple", () => {
    const simple = fullContext({ advanced: false });
    expect(resolveSettingsTarget("general", simple)).toEqual({ page: "general" });
    expect(resolveSettingsTarget("activity", simple)).toEqual({ page: "data", anchor: "activity", advanced: true });
    expect(resolveSettingsTarget("backups", simple)).toEqual({ page: "transfer", anchor: "take-out" });
    expect(resolveSettingsTarget("import", simple)).toEqual({ page: "transfer", anchor: "bring-in" });
    expect(resolveSettingsTarget("decisionModel", simple)).toEqual({ page: "ai", anchor: "routing", advanced: true });
    expect(resolveSettingsTarget("phone", simple)).toEqual({ page: "phone" });
    expect(needsAdvanced({ page: "general" }, fullContext())).toBe(false);
  });

  it.each(Object.keys(LEGACY_SETTINGS) as AppSettingsSection[])("lands old link %s on a real page in Simple too", (id) => {
    for (const ctx of Object.values(PEOPLE)) {
      const simple = { ...ctx, advanced: false };
      const target = resolveSettingsTarget(id, simple);
      expect(SETTINGS_PAGES.find((page) => page.id === target.page)?.when({ ...simple, advanced: Boolean(target.advanced) })).toBe(true);
    }
  });

  it("finds every Advanced-only row from Simple, marked Advanced; Simple's own homes win for moved rows", () => {
    const simple = fullContext({ advanced: false });
    for (const query of ["parallel threads", "effort", "spending", "storage"]) {
      const hit = find(query, simple)[0];
      expect(hit, query).toBeDefined();
      expect(hit!.advanced, query).toBe(true);
    }
    expect(find("language", simple)[0]?.entry.page).toBe("general");
    expect(find("notifications", simple)[0]?.entry.page).toBe("general");
    expect(resolveSettingsTarget("app", simple, "typing")).toEqual({ page: "general", anchor: "typing" });
    expect(resolveSettingsTarget("phone", simple, "reach").advanced).toBeUndefined();
    expect(resolveSettingsTarget("phone", simple, "more-ways").advanced).toBe(true);
    for (const word of ["simple", "advanced", "panel", "view"]) {
      expect(first(word, simple)).toMatchObject({ page: "appearance", anchor: "view" });
    }
    for (const [word, anchor] of [["font", "font"], ["chat width", "chat-width"], ["pinned panels", "pinned-panels"]] as const) {
      expect(first(word, simple)).toMatchObject({ page: "appearance", anchor, advanced: true });
    }
    expect(find("backups", simple)[0]).toMatchObject({ entry: { page: "transfer" }, advanced: undefined });
  });

  it("finds Your other computers without Advanced mode, on this computer only", () => {
    for (const advanced of [false, true]) {
      for (const query of ["other computers", "another computer", "tailscale", "your other", "laptop"]) {
        const hit = find(query, fullContext({ advanced })).find((found) => found.entry.id === "other-computers");
        expect(hit, query).toMatchObject({ entry: { page: "phone", anchor: "computers" }, elsewhere: false });
        expect(hit!.advanced, query).toBeUndefined();
      }
      expect(find("tailscale", fullContext({ advanced }))[0]?.entry.id).toBe("other-computers");
    }
    const cloud = find("other computers", fullContext({ desktop: false, here: false, cloud: true, environments: false }));
    expect(cloud.filter((found) => found.entry.id === "other-computers")).toEqual([]);
  });

  it("names Phone & devices the same on every place: there is no This server page", () => {
    for (const ctx of Object.values(PEOPLE)) expect(visiblePages(ctx).find((page) => page.id === "phone")?.labelKey).toBe("settings.section.phoneDevices");
    expect(JSON.stringify(SETTINGS_PAGES)).not.toContain("thisServer");
  });

  it.each([false, true])("finds linked servers only for admins (advanced=%s)", (advanced) => {
    const server = fullContext({ here: false, advanced });
    expect(first("linked servers", server)).toMatchObject({ page: "people", anchor: "linked-servers" });
    expect(find("linked servers", { ...server, admin: false })).toEqual([]);
    expect(find("linked servers", { ...server, cloud: true })).toEqual([]);
  });

  it("shows People to admins of a team or a self-hosted server only, and Plan & billing where the plan can be read", () => {
    expect(ids(PEOPLE["a team admin"])).toContain("people");
    expect(ids(PEOPLE["a team member"])).not.toContain("people");
    expect(ids(fullContext({ desktop: false, here: false, admin: true }))).toContain("people");
    expect(ids(PEOPLE["My Cloud's page in the desktop window"])).not.toContain("people");
    expect(ids(PEOPLE["a team member"])).not.toContain("plan");
    expect(ids(fullContext({ plan: false }))).not.toContain("plan");
  });

  it("AC-E1 shows People on a connected server's page in the desktop window, and AC-E3 also on the desktop app's own computer, for the Share card", () => {
    expect(ids(fullContext({ desktop: true, here: false, admin: true, cloud: false }))).toContain("people");
    expect(ids(fullContext({ desktop: true, here: true, admin: true, cloud: false }))).toContain("people");
    expect(ids(fullContext({ desktop: true, here: true, admin: false, cloud: false }))).not.toContain("people");
    expect(ids(fullContext({ desktop: true, here: true, admin: true, cloud: false, advanced: false }))).not.toContain("people");
    expect(ids(fullContext({ desktop: true, here: false, admin: false, cloud: false }))).not.toContain("people");
  });

  it("offers a team's member none of the installation's admin pages, and a team's admin all of them", () => {
    for (const page of ["ai", "desktops", "usage", "transfer"] as const) {
      expect(ids(PEOPLE["a team member"])).not.toContain(page);
      expect(ids(PEOPLE["a team admin"])).toContain(page);
    }
    expect(ids(PEOPLE["a team member"])).toContain("data");
    expect(ids(PEOPLE["a team admin"])).toContain("data");
  });

  it("drops the place's pages and Plan & billing for a paired client, which keeps This app", () => {
    expect(ids(fullContext({ client: true }))).toEqual(["overview", "account", "general", "appearance", "app"]);
  });
});

describe("old links", () => {
  const legacy = Object.keys(LEGACY_SETTINGS) as AppSettingsSection[];
  it.each(legacy)("sends %s to a page that exists, for every person", (id) => {
    for (const ctx of Object.values(PEOPLE)) {
      const target = resolveSettingsTarget(id, ctx);
      expect(SETTINGS_PAGES.find((page) => page.id === target.page)?.when(ctx)).toBe(true);
    }
  });

  it("lands each old page where the design says", () => {
    const ctx = fullContext();
    const where = (id: AppSettingsSection) => resolveSettingsTarget(id, ctx);
    expect(where("companion")).toEqual({ page: "phone" });
    expect(where("remote")).toEqual({ page: "phone" });
    expect(resolveSettingsTarget("remote", fullContext({ client: true }))).toEqual({ page: "app", anchor: "your-computers" });
    expect(where("engines")).toEqual({ page: "ai", anchor: "providers" });
    expect(where("aiPool")).toEqual({ page: "ai", anchor: "ai-pool" });
    expect(where("connections")).toEqual({ page: "ai", anchor: "ai-keys" });
    expect(where("imageGeneration")).toEqual({ page: "ai", anchor: "images" });
    expect(where("computer")).toEqual({ page: "desktops" });
    expect(where("logins")).toEqual({ page: "vault" });
    expect(where("cloudAccount")).toEqual({ page: "plan", anchor: "plan" });
    expect(resolveSettingsTarget("cloudAccount", fullContext({ plan: false }))).toEqual({ page: "account" });
    expect(where("organization")).toEqual({ page: "account", anchor: "organization" });
    expect(where("desktopWorkspaces")).toEqual({ page: "app", anchor: "your-computers" });
    expect(where("backups")).toEqual({ page: "transfer", anchor: "take-out" });
    expect(where("import")).toEqual({ page: "transfer", anchor: "bring-in" });
    expect(where("activity")).toEqual({ page: "data", anchor: "activity" });
    expect(where("experimental")).toEqual({ page: "bots", anchor: "early" });
    expect(where("skills")).toEqual({ page: "bots", anchor: "skills" });
    expect(where("updates")).toEqual({ page: "app", anchor: "updates" });
    expect(resolveSettingsTarget("updates", PEOPLE["My Cloud in a browser (owner)"])).toEqual({ page: "overview" });
    expect(where("usage")).toEqual({ page: "usage" });
  });

  it("opens Overview, saying so, when the page can't exist on this place", () => {
    expect(resolveSettingsTarget("botAccess", PEOPLE["a team member"])).toEqual({ page: "overview", missing: "people" });
  });
});

describe("search", () => {
  it.each(["phone", "pair", "qr", "iphone", "android", "this server", "pair a device", "connect your phone"])("puts Phone & devices first for “%s”", (query) => {
    expect(first(query)?.page).toBe("phone");
  });

  it.each(["name", "my name", "photo", "avatar", "profile", "profile picture"])("puts About you first for “%s”", (query) => {
    expect(first(query)?.anchor).toBe("about-you");
  });

  it.each(["spending", "cost", "tokens"])("puts Spending first for “%s”", (query) => expect(first(query)?.page).toBe("usage"));
  it.each(["notifications", "sounds"])("puts General › Notifications first for “%s”", (query) => expect(first(query)?.anchor).toBe("notifications"));
  it.each(["password", "login"])("puts Vault first for “%s”", (query) => expect(first(query)?.page).toBe("vault"));
  it.each(["dark mode", "night mode"])("puts Light or dark first for “%s”", (query) => expect(first(query)?.id).toBe("light-dark"));
  it.each(["sign in", "log in", "log out"])("puts Your account first for “%s”", (query) => expect(first(query)?.page).toBe("account"));
  it.each(["wallpaper", "background"])("puts Sidebar picture first for “%s”", (query) => expect(first(query)?.id).toBe("sidebar-picture"));
  it.each(["cancel", "billing", "invoice", "subscription", "refund"])("puts Plan & billing first for “%s”", (query) => expect(first(query)?.page).toBe("plan"));
  it.each([false, true])("targets individual typing controls in General (advanced %s)", (advanced) => {
    const ctx = fullContext({ advanced });
    for (const [query, anchor] of [["language", "language"], ["send key", "send-key"], ["shift+enter", "send-key"], ["voice", "talk"]] as const) {
      expect(first(query, ctx)).toMatchObject({ page: "general", anchor });
    }
    expect(resolveSettingsTarget("app", ctx, "typing")).toEqual({ page: "general", anchor: "typing" });
  });

  it.each(["voice", "microphone", "dictation"])("finds the Talk shortcut for “%s” only when available", (query) => {
    expect(first(query)?.id).toBe("talk");
    for (const ctx of [fullContext({ talkShortcut: false }), fullContext({ here: false })]) {
      expect(find(query, ctx).some(({ entry }) => entry.id === "talk")).toBe(false);
    }
  });
  it("puts All bots on You and your bots", () => expect(first("all bots")?.page).toBe("bots"));
  it.each(["jev", "cloudflare", "system one"])("puts AI › Routing and extraction first for “%s”, where that key's field is", (query) => expect(first(query)?.id).toBe("routing"));
  it.each(["image key", "picture key", "nano banana"])("puts AI › Images first for “%s”, where that key's field is", (query) => expect(first(query)?.id).toBe("images"));
  it.each(["treg", "twitter"])("finds the Apps panel, where the X card holds the treg key, for “%s”", (query) => expect(find(query).map((hit) => hit.entry.id)).toContain("apps"));
  it.each(["kimi", "z.ai", "zai", "glm", "glm coding plan", "hidden providers", "unhide"])("puts AI › Providers first for “%s”", (query) => expect(first(query)?.id).toBe("providers"));
  it("finds AI › Providers for “cursor” beside importing from Cursor", () => expect(find("cursor").map((hit) => hit.entry.id)).toEqual(expect.arrayContaining(["providers", "ai-apps"])));
  it("finds Glance only on desktops that have its switch", () => {
    expect(first("glance")?.anchor).toBe("glance");
    expect(find("glance", fullContext({ glance: false }))).toHaveLength(0);
    expect(find("glance", fullContext({ desktop: false }))).toHaveLength(0);
  });

  it("finds the strip above other apps only on desktops that have its switch", () => {
    expect(first("always on top")?.anchor).toBe("desk-strip");
    expect(find("always on top", fullContext({ deskStrip: false }))).toHaveLength(0);
  });

  it.each(["diagnostics", "logs", "start over", "factory reset", "environments"])("limits %s to desktop controls", (query) => {
    expect(first(query)?.page).toBe("app");
    for (const ctx of [fullContext({ client: true }), PEOPLE["My Cloud in a browser (owner)"]]) {
      expect(find(query, ctx).some(({ entry }) => entry.page === "app")).toBe(false);
    }
  });

  it("opens the exact chat control from Simple and skips controls that a paired app lacks", () => {
    const simple = fullContext({ advanced: false });
    expect(first("tool calls", simple)?.anchor).toBe("tool-calls");
    expect(find("tool calls", { ...simple, client: true })).toHaveLength(0);
    expect(resolveSettingsTarget("appearance", simple, first("this run", simple)?.anchor)).toEqual({
      page: "appearance", anchor: "run-card", advanced: true,
    });
    expect(resolveSettingsTarget("app", simple, first("environments", simple)?.anchor)).toEqual({
      page: "app", anchor: "your-computers", advanced: true,
    });
  });

  it.each(["startup", "open at login", "login", "talk", "microphone"])("limits General results for %s to the desktop", (query) => {
    const general = (ctx: SettingsContext) => find(query, ctx).filter(({ entry }) => entry.page === "general");
    expect(general(fullContext())).toHaveLength(1);
    expect(general(PEOPLE["My Cloud in a browser (owner)"])).toHaveLength(0);
    expect(general(fullContext({ client: true }))).toHaveLength(0);
  });

  it("skips text size when the desktop cannot adjust it", () => {
    expect(find("text size", fullContext({ textSize: false }))).toHaveLength(0);
    expect(first("text size", fullContext({ textSize: true }))?.anchor).toBe("text-size");
  });

  it.each([false, true])("opens the exact Appearance row for text size and message color (advanced %s)", (advanced) => {
    const ctx = fullContext({ advanced });
    for (const [query, anchor] of [["text size", "text-size"], ["message color", "bubbles"]] as const) {
      const entry = first(query, ctx);
      expect(entry).toMatchObject({ page: "appearance", anchor });
      expect(resolveSettingsTarget("appearance", ctx, entry?.anchor)).toEqual({ page: "appearance", anchor });
    }
  });

  it.each([
    ["ai", "hidden providers"], ["ai", "api keys"], ["usage", "spending"], ["usage", "export csv"],
    ["transfer", "backup"], ["transfer", "import"], ["transfer", "restore"], ["transfer", "move to cloud"],
  ] as const)("keeps the %s notice and hides search results for %s after access denial", (page, query) => {
    const waiting = fullContext({ admin: false });
    const denied = { ...waiting, adminDenied: true };
    const matches = (ctx: SettingsContext) => find(query, ctx).some(({ entry }) => entry.page === page);
    expect(ids(denied)).toContain(page);
    expect(matches(waiting)).toBe(true);
    expect(matches(denied)).toBe(false);
    expect(matches({ ...denied, advanced: false, places: true, here: false })).toBe(false);
  });

  it.each([false, true])("limits desktop setup to the accessible controls (advanced %s)", (advanced) => {
    const local = fullContext({ advanced });
    const cloud = fullContext({ advanced, here: false, cloud: true });
    const denied = fullContext({ advanced, admin: false, adminDenied: true });
    const desktops = (query: string, ctx: SettingsContext) => find(query, ctx).filter(({ entry }) => entry.page === "desktops");
    for (const query of ["private desktop", "docker", "podman", "sandbox", "container"]) {
      expect(first(query, local)).toMatchObject({ page: "desktops", anchor: "desktops" });
      expect(desktops(query, cloud)).toHaveLength(0);
      expect(desktops(query, denied)).toHaveLength(0);
    }
    for (const query of ["vps", "own server", "cloud desktops"]) {
      expect(first(query, cloud)?.id).toBe("desktop-kinds");
      expect(desktops(query, denied)).toHaveLength(0);
    }
    expect(first("search engine", denied)?.anchor).toBe("browser");
    for (const anchor of ["desktops", "desktop-details"]) {
      expect(resolveSettingsTarget("desktops", local, anchor).anchor).toBe(anchor);
      expect(resolveSettingsTarget("desktops", denied, anchor)).toEqual(resolveSettingsTarget("desktops", denied));
    }
  });

  it("offers tours only where users can replay them", () => {
    expect(first("welcome tour")?.anchor).toBe("tour");
    expect(find("welcome tour", PEOPLE["a team admin"])).toHaveLength(0);
    expect(find("welcome tour", fullContext({ client: true }))).toHaveLength(0);
  });

  it("offers domain settings only to admins on a self-hosted server", () => {
    const server = fullContext({ here: false, desktop: false });
    expect(first("domain", server)?.anchor).toBe("address");
    for (const ctx of [fullContext(), { ...server, admin: false }, { ...server, cloud: true }, { ...server, client: true }]) {
      expect(find("domain", ctx)).toHaveLength(0);
    }
  });

  it("finds Activity in Data where it exists: a browser, for an admin", () => {
    expect(first("activity", PEOPLE["a team admin"])?.anchor).toBe("activity");
    expect(find("activity", fullContext()).some((hit) => hit.entry.anchor === "activity")).toBe(false);
  });

  it("offers Members on a shared computer or a server and Bot access to team admins", () => {
    const shared = fullContext({ sharing: true, advanced: false });
    const server = fullContext({ here: false, cloud: false });
    const team = PEOPLE["a team admin"];
    for (const query of ["members", "invite", "roles"]) {
      expect(first(query, shared)?.anchor).toBe("members");
      expect(first(query, server)?.anchor).toBe("members");
      for (const ctx of [{ ...shared, sharing: false }, { ...shared, sharing: undefined }, team]) {
        expect(find(query, ctx).filter((hit) => hit.entry.page === "people")).toEqual([]);
      }
    }
    expect(first("bot access", team)?.anchor).toBe("bot-access");
    for (const ctx of [shared, server, PEOPLE["a team member"]]) {
      expect(find("bot access", ctx).filter((hit) => hit.entry.page === "people")).toEqual([]);
    }
  });

  it.each([["limits", "limits"], ["parallel threads", "parallel"], ["group turns", "group-turns"]] as const)(
    "keeps %s out of a team member's results in both views", (query, anchor) => {
      for (const advanced of [false, true]) {
        expect(first(query, { ...PEOPLE["a team admin"], advanced })?.anchor).toBe(anchor);
        expect(find(query, { ...PEOPLE["a team member"], advanced }).filter((hit) => hit.entry.page === "bots")).toEqual([]);
      }
    });

  it("keeps the billing portal in the browser and checks each desktop control separately", () => {
    const browser = PEOPLE["My Cloud in a browser (owner)"];
    expect(first("billing", browser)?.anchor).toBe("plan");
    for (const ctx of [browser, fullContext({ weeklyUsage: false, together: false }), fullContext({ weeklyUsage: false, together: undefined })]) {
      for (const query of ["this week", "weekly", "together"]) {
        expect(find(query, ctx).filter((hit) => hit.entry.page === "plan")).toEqual([]);
      }
    }
    expect(first("weekly", fullContext({ together: false }))?.anchor).toBe("this-week");
    expect(first("together", fullContext({ weeklyUsage: false }))?.anchor).toBe("together");
  });

  it("checks the server and desktop controls before offering notification settings", () => {
    expect(first("push notifications")?.anchor).toBe("phone-push");
    expect(first("newsletter")?.anchor).toBe("emails");
    for (const phonePush of [undefined, false]) {
      expect(find("push notifications", fullContext({ phonePush }))).toEqual([]);
    }
    for (const ctx of [fullContext({ updatesConsent: false }), fullContext({ client: true }), PEOPLE["My Cloud in a browser (owner)"]]) {
      expect(find("newsletter", ctx)).toEqual([]);
    }
  });

  it("opens a specific storage control when available and keeps the attachment group separate", () => {
    const simple = fullContext({ advanced: false });
    for (const [query, anchor] of [["approval history", "approval-history"], ["decision log", "approval-history"],
      ["event log cleanup", "cleanup"], ["retention", "cleanup"], ["attachments", "storage"]] as const) {
      expect(find(query, simple)[0]).toMatchObject({ entry: { page: "data", anchor }, advanced: true });
    }
    expect(find("approval history", { ...simple, approvalHistory: false })).toEqual([]);
  });

  describe.each([["Simple", false], ["Advanced", true]] as const)("Import & export in %s", (_mode, advanced) => {
    const owner = fullContext({ advanced });
    it.each(["grok", "grok bot", "move from"])("puts Move from Grok Bot first for “%s”, with no Advanced tag", (query) => {
      expect(find(query, owner)[0]).toMatchObject({ entry: { id: "grok-move", page: "transfer", anchor: "grok-move" }, advanced: undefined });
    });

    it.each(["import", "bring", "export", "backup", "restore"])("lands “%s” on Import & export", (query) => {
      const hit = find(query, owner)[0];
      expect(hit?.entry.page, query).toBe("transfer");
      expect(hit?.advanced, query).toBeUndefined();
    });

    it("finds each row by its natural words", () => {
      const found = (query: string) => find(query, owner).map((hit) => hit.entry.id);
      expect(found("import")).toEqual(expect.arrayContaining(["page:transfer", "grok-move", "ai-apps", "backup-import", "bring-in"]));
      expect(found("export")).toEqual(expect.arrayContaining(["page:transfer", "backup-export", "take-out"]));
      expect(found("backup")).toEqual(expect.arrayContaining(["backup-export", "backup-import"]));
      expect(first("restore", owner)?.id).toBe("backup-import");
    });

    it("offers a team's member none of it, and a team's admin all of it", () => {
      for (const query of ["grok", "import", "export", "backup", "restore", "bring"]) {
        expect(find(query, { ...PEOPLE["a team member"], advanced }).filter((hit) => hit.entry.page === "transfer"), query).toEqual([]);
        expect(find(query, { ...PEOPLE["a team admin"], advanced })[0]?.entry.page, query).toBe("transfer");
      }
    });
  });

  it("lists no import, export or backup row under Data", () => {
    const data = SETTINGS_INDEX.filter((entry) => entry.page === "data").map((entry) => entry.id);
    expect(data).toEqual(["storage", "storage-report", "cleanup", "approval-history", "trash", "activity"]);
  });

  it("finds Advanced rows from Simple too, so they can be used in place", () => {
    expect(find("parallel threads", fullContext({ advanced: false }))[0]?.advanced).toBe(true);
  });

  it("lists This computer's rows under On your other places on My Cloud's rail, and never with one place", () => {
    const wifi = find("wifi", PEOPLE["My Cloud's page in the desktop window"]);
    expect(wifi.find((hit) => hit.entry.id === "wifi")?.elsewhere).toBe(true);
    // My Cloud has no Same Wi-Fi of its own, so its own phone page isn't offered for it.
    expect(wifi.some((hit) => hit.entry.id === "page:phone")).toBe(false);
    expect(find("wifi", PEOPLE["My Cloud in a browser (owner)"]).some((hit) => hit.entry.id === "wifi")).toBe(false);
  });

  it("finds nothing for nonsense, and never a row whose page can't show here", () => {
    expect(find("zzqx")).toEqual([]);
    for (const hit of find("people", PEOPLE["a team member"])) expect(hit.entry.page).not.toBe("people");
  });

  it("has a label in English for every row, and every row's page is a real page", () => {
    for (const entry of SETTINGS_INDEX) {
      expect(en[entry.labelKey], entry.id).toBeTruthy();
      expect(SETTINGS_PAGES.some((page) => page.id === entry.page), entry.id).toBe(true);
    }
  });
});
