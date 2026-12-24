// Every real place in Settings, as the person reads it in English: the list bots cite instead of guessing a menu path.
// shared/settings-places.ts is this list written out (scripts/gen-settings-places.ts); settings-places.test.ts fails
// when the two differ.
import type { SettingsPlace } from "../../../shared/settings-places.ts";
import { ADVANCED_PAGES, fullContext, pageById, SETTINGS_INDEX, SETTINGS_PAGES, type SettingsContext, type SettingsIndexEntry, type SettingsPage } from "./settings-index.ts";

const HOW_TO_OPEN = "Settings opens from the menu under your name at the bottom of the sidebar. In the desktop app, press Cmd+, on Mac or Ctrl+, on Windows and Linux. In a browser, look for Help under This browser. Overview shows the current computer, Cloud or server.";

const ARROW = " → ";
const JUMPS: Record<NonNullable<SettingsIndexEntry["jump"]>, string> = {
  apps: "the Apps panel (Connect apps, at the bottom of the sidebar)",
  automations: "Automations, in the sidebar",
  bot: "a bot's own Settings (click the bot's name at the top of its chat)",
  shortcuts: "the keyboard shortcut list (the menu under the person's name → Keyboard shortcuts)",
};
/** Pages whose places differ by more than one kind, written out for them and their rows. */
const PAGE_ONLY: Partial<Record<SettingsPage["id"], string>> = {
  people: "a Team Cloud's or a self-hosted server's Settings, for admins, in a browser or in the desktop app through Connect to a server; on the desktop app's own computer only in Advanced mode, for Share this computer, with its members while sharing is on",
};

/** Where a page or row shows when it is not on every place: on this computer's own page in the desktop app, on another
 * place's page there, or in a browser; else the one kind of place that has it. */
const SEEN = { here: {}, elsewhere: { here: false }, browser: { desktop: false, here: false, home: false, cloud: true } } satisfies Record<string, Partial<SettingsContext>>;
const ADMIN_LIMITS = "personal places and places where you are a team admin";
const ROW_ONLY: Partial<Record<string, string>> = {
  "desktop-kinds": "a place where you manage desktops",
  "private-desktop": "a computer or self-hosted server where you manage desktops",
  talk: "this Mac when the talk shortcut is available",
  "phone-push": "a server that supports phone alerts",
  limits: ADMIN_LIMITS,
  parallel: ADMIN_LIMITS,
  "group-turns": ADMIN_LIMITS,
  "approval-history": "a place that reports how long it keeps approval history",
  members: "a self-hosted server, for admins, or on this computer while sharing is on. For Team Cloud invitations, use People → Invite someone in the sidebar",
  "linked-servers": "a self-hosted server, for admins, or on this computer while sharing is on",
  "linked-agents": "a self-hosted server, for admins, or on this computer while sharing is on",
  "bot-access": "a team, for admins",
  emails: "the desktop app when it offers email preferences",
  together: "the desktop app where both places are available. Turn this on from This computer",
  "this-week": "the desktop app when your plan shows weekly usage",
  "run-review": "the owner",
};
const SEEN_ON: Record<string, string> = {
  elsewhere: "a self-hosted server, for admins", here: "the desktop app, on this computer's own page", "here,elsewhere": "the desktop app", "elsewhere,browser": "a Cloud's or server's own page", browser: "Seira in a browser",
};
const KINDS: ReadonlyArray<{ only: string; ctx: Partial<SettingsContext> }> = [
  { only: "a Team Cloud's or a self-hosted server's Settings, for admins, in a browser or in the desktop app through Connect to a server; never the desktop app's own computer", ctx: { team: true } },
  { only: "a company's managed Seira", ctx: { organization: true } },
  { only: "a place with the skills library on", ctx: { skills: true } },
  { only: "a place with helper tasks on", ctx: { helperTasks: true } },
  { only: "a server that manages installations", ctx: { installations: true } },
];

function onlyOn(shows: (ctx: SettingsContext) => boolean): string | undefined {
  const seen = (Object.keys(SEEN) as Array<keyof typeof SEEN>).filter((name) => shows(fullContext(SEEN[name])));
  if (seen.length === 3) return undefined;
  const named = seen.length ? SEEN_ON[seen.join(",")] : undefined;
  if (named) return named;
  return KINDS.find(({ ctx }) => shows(fullContext(ctx)))?.only;
}

function fill(text: string): string {
  return text.replaceAll("{app}", "Seira").replaceAll("{place}", "My Cloud");
}

/** The places, in Settings' own order, with their labels read from `labels` (the English catalog). */
export function buildSettingsPlaces(labels: Readonly<Record<string, string>>): SettingsPlace[] {
  const label = (key: string) => {
    const text = labels[key];
    if (!text) throw new Error(`no English label for ${key}`);
    return fill(text);
  };
  const pagePath = (page: SettingsPage) => `Settings${ARROW}${label(page.labelKey)}`;
  const places: SettingsPlace[] = [];
  for (const page of SETTINGS_PAGES) {
    const only = PAGE_ONLY[page.id] ?? onlyOn(page.when);
    places.push({
      id: `page:${page.id}`, path: pagePath(page), words: page.synonyms,
      ...(ADVANCED_PAGES.includes(page.id) ? { advanced: true as const } : {}), ...(only ? { only } : {}),
    });
  }
  for (const entry of SETTINGS_INDEX) {
    if (entry.jump) {
      places.push({ id: entry.id, path: JUMPS[entry.jump], words: [...new Set([label(entry.labelKey).toLowerCase(), ...(entry.synonyms ?? [])])] });
      continue;
    }
    const page = pageById(entry.page);
    const own = label(entry.labelKey);
    const section = entry.sectionKey && ![own, label(page.labelKey)].includes(label(entry.sectionKey)) ? label(entry.sectionKey) : null;
    const path = [pagePath(page), ...(section ? [section] : []), ...(own !== label(page.labelKey) ? [own] : [])].join(ARROW);
    const advanced = Boolean(entry.advanced) || ADVANCED_PAGES.includes(entry.page);
    const only = ROW_ONLY[entry.id] ?? PAGE_ONLY[entry.page] ?? onlyOn((ctx) => page.when(ctx) && (entry.when?.(ctx) ?? true));
    places.push({
      id: entry.id, path, words: [...new Set([...(entry.topFor ?? []), ...(entry.synonyms ?? [])])],
      ...(advanced ? { advanced: true as const } : {}), ...(only ? { only } : {}),
    });
  }
  places.push(
    { id: "sidebar", path: "the sidebar", words: ["sidebar", "order", "pin", "group", "archive"] },
  );
  return places;
}

/** shared/settings-places.ts as committed: the shape, then one place per line. */
export function settingsPlacesFile(labels: Readonly<Record<string, string>>): string {
  return [
    "// Written by scripts/gen-settings-places.ts from Settings' own index and the English catalog; edit those, then run it.",
    "",
    "/** A real place in Settings, as the person reads it in English. `advanced`: only Advanced mode shows it; `simplePath`:",
    " * where Simple mode shows it instead. `only`: the one kind of place or app it shows on. */",
    "export interface SettingsPlace {",
    "  id: string;",
    "  path: string;",
    "  words: string[];",
    "  advanced?: true;",
    "  simplePath?: string;",
    "  only?: string;",
    "}",
    "",
    `export const SETTINGS_HOW_TO_OPEN = ${JSON.stringify(HOW_TO_OPEN)};`,
    "",
    "export const SETTINGS_PLACES = [",
    ...buildSettingsPlaces(labels).map((place) => `  ${JSON.stringify(place)},`),
    "] as const satisfies readonly SettingsPlace[];",
    "",
    "export type SettingsPlaceId = (typeof SETTINGS_PLACES)[number][\"id\"];",
    "",
  ].join("\n");
}
