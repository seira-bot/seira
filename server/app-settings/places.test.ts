import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { SETTINGS_PLACES, type SettingsPlace } from "../../shared/settings-places.ts";
import { findPlaceEntries, findPlaces, findUiPlaces, placeAccess, placePath, placesList, settingsPlaceById } from "./places.ts";
import { UI_PLACES } from "../../shared/ui-places.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const ARROW = " → ";

describe("places", () => {
  it("name a place by its path, with when only Advanced mode or one kind of place shows it", () => {
    expect(placePath("keys")).toBe("Settings → AI → Other services");
    expect(placePath("language")).toBe("Settings → General → Language");
    expect(placePath("send-key")).toBe("Settings → General → Send messages with");
    expect(placePath("wifi")).toMatch(/\(only in the desktop app, on this computer's own page\)$/);
  });

  it("find a place by the person's words", () => {
    expect(findPlaces("api key")[0]).toBe("Settings → AI → Other services. Id for show_place: keys.");
    expect(findPlaces("glm")[0]).toBe("Settings → AI → Providers. Id for show_place: providers.");
    expect(findPlaces("pair my phone")[0]).toMatch(/^Settings → Phone & devices/);
    expect(findPlaces("connect gmail")[0]).toMatch(/^the Apps panel/);
    expect(findPlaces("zz")).toEqual([]);
  });

  it("give the id for show_place beside each place that has a Settings page, and none beside the rest", () => {
    expect(findPlaces("ai pool")[0]).toBe("Settings → AI → AI pool → Share usage across AIs. Id for show_place: ai-pool.");
    expect(findPlaces("connect gmail")[0]).not.toContain("Id for show_place");
    const lines = placesList().split("\n");
    expect(lines).toContain("Settings → AI → AI pool → Share usage across AIs. Id for show_place: ai-pool.");
    expect(lines.filter((line) => line.includes("Id for show_place")).length).toBe(SETTINGS_PLACES.filter((place) => settingsPlaceById(place.id)).length);
    expect(settingsPlaceById("advanced-mode")?.path).toBe("Settings → Appearance → View");
    for (const id of ["sidebar", "apps", "automations", "bot", "shortcuts", "wake-automations"]) expect(settingsPlaceById(id), id).toBeUndefined();
  });

  it("match a place by its id too", () => {
    expect(findPlaceEntries("ai-pool").map((place) => place.id)).toContain("ai-pool");
  });

  it("name an id for show_place only for an exact own id", () => {
    expect(settingsPlaceById("ai-pool")?.id).toBe("ai-pool");
    expect(settingsPlaceById("page:ai")?.id).toBe("page:ai");
    for (const id of ["AI-pool", "__proto__", "constructor", "", 7, undefined, null, "ai-pool "]) expect(settingsPlaceById(id), String(id)).toBeUndefined();
  });

  it("list every place after how Settings opens", () => {
    const lines = placesList().split("\n");
    expect(lines[0]).toMatch(/^Settings opens from/);
    expect(lines).toHaveLength(SETTINGS_PLACES.length + 1);
  });
});

describe("UI map search", () => {
  it("gives a control outside Settings with its name, position and clicks in order", () => {
    const hit = findUiPlaces("calendar")[0]!;
    expect(hit).toMatch(/^Calendar: top right of the Automations page/);
    expect(hit).toContain("Clicks: Click Automations in the sidebar → Click Calendar, at the top right of the page");
    expect(findUiPlaces("draw as workflow")[0]).toMatch(/^Draw as workflow: in the Message actions menu.*Clicks: Point at the message → Click the ⋯ button beside it \(Message actions\) → Click Draw as workflow/);
    expect(findUiPlaces("board")[0]).toMatch(/^Board: sidebar, a row under Inbox/);
  });

  it("says nothing for words no entry holds", () => {
    expect(findUiPlaces("zz")).toEqual([]);
    expect(findUiPlaces("quantum flux capacitor")).toEqual([]);
  });

  it("says when only Advanced mode shows a control, and gives the Simple path when it has one", () => {
    expect(findUiPlaces("find in conversation")[0]).toContain("Shown in Advanced mode only; in Simple mode: Click the bot's name at the top left of the chat, then Details, then Find in conversation.");
    expect(findUiPlaces("all threads")[0]).toContain("Shown in Advanced mode only.");
    expect(findUiPlaces("shared folders")[0]).toContain("In Advanced mode: Click Files under Tools, at the bottom of the sidebar.");
    expect(findUiPlaces("attach files")[0]).not.toContain("Advanced");
    expect(findUiPlaces("search apps")[0]).not.toContain("Advanced");
  });

  it("names the controls of a chat with one bot only in such a chat, and Stop in a group chat too", () => {
    const names = (room: boolean) => findUiPlaces("permission interrupt later", 5, placeAccess({}, true, room)).join("\n");
    expect(names(false)).toMatch(/How the bot works in this chat[\s\S]*Choose when to send|Choose when to send[\s\S]*How the bot works in this chat/);
    expect(names(true)).not.toMatch(/How the bot works in this chat|Choose when to send/);
    expect(names(true)).toContain("Stop: left of the round Send");
  });

  /** What server/index.ts tells of three kinds of place, everything switched on. */
  const on = { macAppStore: false, skills: true, learn: true, workflows: true, installations: true, pages: true, phonePush: true, multipleThreads: true, helperTasks: true };
  const ownServer = { ...on, desktop: false, shared: true, team: false, cloud: false, files: false, people: false };
  const ownComputer = { ...ownServer, desktop: true, installations: false };
  const teamCloud = { ...on, desktop: false, shared: true, team: true, cloud: true, admin: true, files: true, people: true };
  const all = [...SETTINGS_PLACES, ...UI_PLACES].map((place) => place.id);
  const missing = (facts: Parameters<typeof placeAccess>[0], room = false, owner = true) => { const access = placeAccess(facts, owner, room); return all.filter((id) => !access.visible(id)).sort(); };

  it("leaves a place out only where the server knows that it is not there", () => {
    const filesAndTeam = ["bot-access", "files.add", "files.page", "sidebar.files", "sidebar.people", "sidebar.people-invite"];
    const onlyOnThisComputer = ["add-always-on", "always-on", "keep-awake", "move", "organization", "other-computers", "relay", "tailscale", "talk", "wake-automations", "wifi"];
    const onlyOnAnOwnServer = ["clone", "dashboard", "domain", "estates"], plan = ["page:plan", "plan", "this-week", "together"];
    expect(missing({})).toEqual([]);
    expect(missing(ownServer)).toEqual([...filesAndTeam, ...onlyOnThisComputer, ...plan].sort());
    expect(missing(ownComputer)).toEqual([...filesAndTeam, ...onlyOnAnOwnServer, "page:installations"].sort());
    expect(missing(teamCloud)).toEqual([...onlyOnThisComputer, ...onlyOnAnOwnServer, ...plan, "linked-agents", "linked-servers", "members", "private-desktop", "tour", "your-rhythm"].sort());
  });

  it("names a place it cannot be sure of with its condition: a window, a view or a call set up only in the app", () => {
    const access = placeAccess(ownServer, true, false);
    for (const [words, id] of [["inbox", "sidebar.inbox"], ["new thread", "chat.new-thread"], ["live call", "composer.call"], ["search", "sidebar.search"]] as const) {
      expect(findUiPlaces(words, 5, access).find((line) => line.endsWith(` Id for show_place: ${id}.`)), words).toContain(" Only on ");
    }
    for (const [words, condition] of [["check for updates", "the desktop app"], ["tray", "the desktop app"], ["audit log", "Seira in a browser"], ["decision log", "a place that reports how long it keeps approval history"]] as const) {
      expect(findPlaces(words, 6, access)[0], words).toContain(`only in ${condition}`);
    }
  });

  it("knows the owner's places in a group chat too, but not the controls of a chat with one bot", () => {
    const direct = ["chat.all-threads", "chat.new-thread", "composer.call", "composer.setup", "composer.when"];
    expect(missing(ownServer, true).filter((id) => !missing(ownServer).includes(id))).toEqual(direct);
    expect(placeAccess(ownServer, true, true)).toMatchObject({ admin: false, cards: false });
    expect(missing(ownServer, true, false)).toEqual(expect.arrayContaining(["keys", "page:ai", "backup-export", "members", "run-review"]));
  });

  it("limits what it returns and names where a control shows only on one kind of place", () => {
    expect(findUiPlaces("sidebar", 3)).toHaveLength(3);
    expect(findUiPlaces("invite someone")[0]).toContain("Only on admins of a Team Cloud.");
  });

  it("names a server in the desktop window for People, and the app's own computer only for Share this computer", () => {
    expect(settingsPlaceById("page:people")).toMatchObject({
      path: "Settings → People",
      only: expect.stringMatching(/Team Cloud.*self-hosted server.*Connect to a server.*desktop app's own computer only in Advanced mode, for Share this computer/),
    });
    expect(settingsPlaceById("members")).toMatchObject({
      path: "Settings → People → Members",
      only: expect.stringMatching(/self-hosted server.*while sharing is on.*People → Invite someone in the sidebar/),
    });
    expect(settingsPlaceById("bot-access")).toMatchObject({ path: "Settings → People → Bot access", only: "a team, for admins" });
  });

  it("holds an entry for each area the issue names", () => {
    const ids = UI_PLACES.map((place) => place.id);
    for (const area of ["sidebar.", "chat.", "panel.", "composer.", "message.", "automations.", "workflow.", "board.", "files.", "apps."]) expect(ids.some((id) => id.startsWith(area)), area).toBe(true);
    expect(ids).toContain("sidebar.people");
    expect(ids).toContain("sidebar.inbox");
  });
});

/** Every path a place's own path starts with, after "Settings → ", longest first. */
const REAL = [...new Set((SETTINGS_PLACES as readonly SettingsPlace[]).flatMap(({ path, simplePath }) => [path, simplePath ?? ""]).flatMap((path) => {
  if (!path.startsWith(`Settings${ARROW}`)) return [];
  const parts = path.slice(`Settings${ARROW}`.length).replace(/ \(.*\)$/, "").split(ARROW);
  return parts.map((_, index) => parts.slice(0, index + 1).join(ARROW));
}))].sort((a, b) => b.length - a.length);
/** Another app's settings named in our text: the system's, ChatGPT's, a provider's own site. */
const OTHER_APP = /(?:System|ChatGPT|GitHub|Windows|macOS|iOS|Android|phone's|(?:iPhone|phone) app's|Chrome|Bot|bot's) $/;
/** Where people and bots read our words: code, skills, and the English catalog (its translations follow it). */
const SCANNED = ["server", "shared", "packages/phone-protocol/src", "skills", "electron", "src"];
const SOURCE = /\.(?:ts|tsx|mjs|md)$|(?:^|\/)en\.json$/;
const TEST = /\.(?:test|node-test|dom\.test|e2e\.test)\.[cm]?[jt]sx?$|\/testing\/|\.test\.tsx?$/;
/** The docs site and the repository's guides. A dated plan or design record keeps the names of its day. */
const DOCS = ["apps/docs/content", "docs", "README.md"];
const DOC = /\.mdx?$/;
const DATED = /^docs\/(?:plans|superpowers)\//;
/** The ways our text draws a menu path. */
const SEPARATOR = / (?:→|->|›|>) /g;

function* files(path: string, wanted: (path: string) => boolean): Generator<string> {
  if (!statSync(path).isDirectory()) { if (wanted(path)) yield path; return; }
  for (const name of readdirSync(path)) if (name !== "node_modules") yield* files(join(path, name), wanted);
}

/** A "Settings → …" (or "›", ">", "->") in text a bot or a person reads whose whole path is no real place. A `{name}`
 * the app fills in is read as a place it names. */
function inventedPaths(text: string): string[] {
  return pathsIn(text.split("\n").filter((line) => !/^\s*(?:\/\/|\/?\*)/.test(line)));
}

/** The same for a Markdown doc, which has no comments: emphasis and code marks go, and a paragraph is one line, so a
 * path that wraps or is bold in parts is read whole. */
function inventedDocPaths(text: string): string[] {
  return pathsIn(text.replace(/\*\*|__|`/g, "").replace(/[ \t]*\n[ \t]*(?=\S)/g, " ").split("\n"));
}

function pathsIn(lines: string[]): string[] {
  const found: string[] = [];
  for (const line of lines) {
    for (const match of line.matchAll(/\bSettings (?:→|->|›|>) /g)) {
      if (OTHER_APP.test(line.slice(0, match.index))) continue;
      const rest = line.slice(match.index + match[0].length).replace(SEPARATOR, ARROW);
      if (/^\{\w+\}/.test(rest)) continue;
      const hit = REAL.find((path) => rest.startsWith(path) && !/^[\p{L}\p{N}]/u.test(rest.slice(path.length)));
      if (!hit || rest.slice(hit.length).startsWith(ARROW)) found.push(`Settings → ${rest.slice(0, 60)}`);
    }
  }
  return found;
}

describe("menu paths in our own text", () => {
  it("tell a stale path from a real one", () => {
    expect(inventedPaths('"Add it in Settings → API keys."')).toEqual(["Settings → API keys.\""]);
    expect(inventedPaths('"Sign in again in Settings → AI to keep using it."')).toEqual([]);
    expect(inventedPaths('"open Settings → Phone & devices → Your other computers in Seira"')).toEqual([]);
    expect(inventedPaths('"open Settings → AI → API keys"')).toEqual(["Settings → AI → API keys\""]);
    expect(inventedPaths('"in System Settings → Privacy & Security"')).toEqual([]);
    expect(inventedPaths("// Settings → Computers, a comment only")).toEqual([]);
    expect(inventedPaths('"turn it on in Settings > Seira Cloud (Advanced mode)"')).toEqual(["Settings → Seira Cloud (Advanced mode)\""]);
    expect(inventedPaths('"Settings › Desktops & browser › Built-in browser"')).toEqual([]);
    expect(inventedPaths('"open Settings → {section} and choose {open}"')).toEqual([]);
    expect(inventedPaths('  "call.live.needsKey": "Add it in Settings → API keys.",')).toEqual(["Settings → API keys.\","]);
  });

  it("name only places Settings has, so a bot never sends the person to a menu that does not exist", () => {
    const invented = SCANNED.flatMap((dir) => [...files(join(ROOT, dir), (path) => SOURCE.test(path) && !TEST.test(path))].flatMap((path) =>
      inventedPaths(readFileSync(path, "utf8")).map((found) => `${relative(ROOT, path)}: ${found}`)));
    expect(invented).toEqual([]);
  });

  it("read a doc's path whole, past bold marks, code marks, list stars and line breaks", () => {
    expect(inventedDocPaths("Open **Settings → AI → Other services** and paste it.")).toEqual([]);
    expect(inventedDocPaths("Open **Settings** → **AI** → **Providers**.")).toEqual([]);
    expect(inventedDocPaths("Open **Settings → API keys** and paste it.")).toEqual(["Settings → API keys and paste it."]);
    expect(inventedDocPaths("* `Settings → Engines`, a list item")).toEqual(["Settings → Engines, a list item"]);
    expect(inventedDocPaths("open **Settings → Remote\n  access** on the host")).toEqual(["Settings → Remote access on the host"]);
    expect(inventedDocPaths("open Settings → AI\n\n→ Providers is the next paragraph")).toEqual([]);
    expect(inventedDocPaths("With a second input source and System\n    Settings → Keyboard → Input Sources")).toEqual([]);
    expect(inventedDocPaths("An admin sets them in GitHub **Settings → Actions → General**:")).toEqual([]);
  });

  it("name only places Settings has in the docs, so a reader never looks for a menu that does not exist", () => {
    const invented = DOCS.flatMap((top) => [...files(join(ROOT, top), (path) => DOC.test(path) && !DATED.test(relative(ROOT, path)))].flatMap((path) =>
      inventedDocPaths(readFileSync(path, "utf8")).map((found) => `${relative(ROOT, path)}: ${found}`)));
    expect(invented).toEqual([]);
  });
});
