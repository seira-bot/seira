// Where things are in the app, as a bot tells the person: only places from Settings' own index (shared/settings-places.ts)
// and the UI map of the rest of the app (shared/ui-places.ts), so a bot never sends someone to a menu that does not exist.
import { SETTINGS_HOW_TO_OPEN, SETTINGS_PLACES, type SettingsPlace, type SettingsPlaceId } from "../../shared/settings-places.ts";
import { UI_PLACES, type UiPlace } from "../../shared/ui-places.ts";

const PLACES: readonly SettingsPlace[] = SETTINGS_PLACES;
const byId = new Map(PLACES.map((place) => [place.id, place]));
const SCREENS: readonly UiPlace[] = UI_PLACES;
const screensById = new Map(SCREENS.map((place) => [place.id, place]));

/** What the server knows about where a bot answers. Only a known `false` leaves a place out. One that turns on something the
 * server cannot see (which window the person has open, a switch only the app reads) is named with the condition its own
 * entry carries, so what is missing here never makes a bot deny a place that is there. */
export interface PlaceFacts {
  /** The person asking may change this place's settings. Unset: as its owner. */
  admin?: boolean;
  /** This server runs inside the desktop app, on the person's own computer. */
  desktop?: boolean;
  macAppStore?: boolean;
  shared?: boolean;
  team?: boolean;
  cloud?: boolean;
  skills?: boolean;
  learn?: boolean;
  workflows?: boolean;
  installations?: boolean;
  files?: boolean;
  pages?: boolean;
  /** Two people or more in the sidebar's People. */
  people?: boolean;
  phonePush?: boolean;
  /** This bot has a second thread to switch to. */
  multipleThreads?: boolean;
  helperTasks?: boolean;
}

export interface PlaceAccess {
  visible(id: string): boolean;
  cards: boolean;
  admin: boolean;
}

export function placeAccess(facts: PlaceFacts, owner: boolean, room: boolean): PlaceAccess {
  const admin = facts.admin ?? owner;
  const ownComputer = facts.desktop !== false;
  const server = facts.desktop !== true && facts.cloud !== true;
  const teamInvite = admin && facts.team !== false && facts.cloud !== false;
  const outsideStore = facts.macAppStore !== true;

  function visible(id: string): boolean {
    const parent = screensById.get(id)?.parent;
    if (parent && !visible(parent)) return false;
    switch (id) {
      case "sidebar.new-bot": return admin || facts.team !== false;
      case "sidebar.files": case "files.page": case "files.add": return facts.files !== false;
      case "page.share": return admin && facts.pages !== false;
      case "sidebar.people": return teamInvite || facts.people !== false;
      case "sidebar.people-invite": return teamInvite;
      case "chat.all-threads": return !room && facts.multipleThreads !== false;
      case "chat.new-thread": case "composer.setup": case "composer.when": case "composer.call": return !room;
      case "composer.teach": return facts.learn !== false;
      case "automations.workflows": case "message.draw-workflow": case "automations.new": return facts.workflows !== false;

      case "page:people": return admin && (facts.team === true || facts.cloud !== true);
      case "members": case "linked-servers": case "linked-agents": return admin && facts.cloud !== true && (server || facts.shared !== false);
      case "bot-access": return admin && facts.team !== false;
      case "domain": case "dashboard": case "estates": case "clone": return admin && server;
      case "page:installations": return admin && facts.installations !== false;
      case "phone-push": return facts.phonePush !== false;
      case "wifi": case "relay": case "keep-awake": case "wake-automations": case "always-on":
      case "add-always-on": case "other-computers": case "tailscale": case "move": return admin && ownComputer;
      case "talk": case "organization": return ownComputer;
      // A plan is the account's of this computer's app or of a personal Cloud.
      case "page:plan": case "plan": case "together": case "this-week": return admin && facts.team !== true && (ownComputer || facts.cloud !== false);
      case "skills": return facts.skills !== false;
      case "helper-models": return facts.helperTasks !== false;
      case "run-review": return owner;
      case "your-rhythm": case "tour": return facts.team !== true;
      case "apps": case "sidebar.apps": return outsideStore;
      case "private-desktop": return admin && outsideStore && facts.cloud !== true;
      case "page:desktops": case "browser": case "browser-search-engine": case "desktop-kinds": case "saved-steps":
      case "keys": case "backup-model": case "account-rotation": case "routing": case "images": return admin && outsideStore;
      case "sidebar.add-department": case "sidebar.templates": case "apps.mcp-add":
      case "limits": case "parallel": case "group-turns": case "storage": case "storage-report": case "cleanup": case "approval-history": case "activity":
      case "page:ai": case "providers": case "all-bots-model": case "ai-pool": case "limit-reached": case "saved-resets": case "page:usage": case "spending":
      case "page:transfer": case "grok-move": case "ai-apps": case "ai-import": case "backup-import": case "backup-export": case "bring-in": case "take-out": return admin;
      default: return screensById.has(id) || byId.has(id);
    }
  }
  return { visible, cards: owner && !room, admin: admin && !room };
}

function described(place: SettingsPlace): string {
  const notes = [
    ...(place.advanced ? [place.simplePath ? `in Simple mode it is at ${place.simplePath}` : "use Settings search in Simple or open the page in Advanced or Panel"] : []),
    ...(place.only ? [`only in ${place.only}`] : []),
  ];
  return notes.length ? `${place.path} (${notes.join("; ")})` : place.path;
}

/** The place's path, with when only Advanced mode or one kind of place shows it. */
export const placePath = (id: SettingsPlaceId): string => described(byId.get(id)!);

/** Places that show a Settings page (opened at their block) are the ones a card can open. A jump out of Settings and places
 * that are no page have none. */
const NOT_ON_A_PAGE = new Set(["sidebar"]);
const onAPage = (place: SettingsPlace) => place.path.startsWith("Settings") && !NOT_ON_A_PAGE.has(place.id);

/** The Settings place with this exact id that has a Settings page, or undefined. Own keys only. */
export function settingsPlaceById(id: unknown): SettingsPlace | undefined {
  return typeof id === "string" ? PLACES.find((place) => place.id === id && onAPage(place)) : undefined;
}

/** The words a Settings place card carries for a client that does not draw it: the place's own path. */
export const settingsPlaceText = (place: SettingsPlace): string => `${place.path}.`;

const withId = (place: SettingsPlace, access?: PlaceAccess) =>
  (access?.cards !== false && onAPage(place) ? `${described(place)}. Id for show_place: ${place.id}.` : described(place));

/** The places whose words, path or id match `query`, best first, as the entries themselves. */
export function findPlaceEntries(query: string, limit = 6, access?: PlaceAccess): SettingsPlace[] {
  const words = query.toLowerCase().split(/[^\p{L}\p{N}&'-]+/u).filter((word) => word.length > 1);
  if (!words.length) return [];
  const phrase = words.join(" ");
  return PLACES.map((place) => {
    const path = place.path.toLowerCase();
    const whole = place.words.includes(phrase) || path.endsWith(phrase) ? 10 : 0;
    const score = words.reduce((sum, word) => sum + (place.words.includes(word) ? 3 : path.includes(word) || place.id.includes(word) || place.words.some((one) => one.includes(word)) ? 1 : 0), whole);
    return { place, score };
  }).filter((hit) => hit.score > 0 && (!access || access.visible(hit.place.id))).sort((a, b) => b.score - a.score).slice(0, limit).map((hit) => hit.place);
}

/** The same search, one line per place, with the id for show_place when a card can open it. */
export const findPlaces = (query: string, limit = 6, access?: PlaceAccess): string[] => findPlaceEntries(query, limit, access).map((place) => withId(place, access));

/** Every place, one per line, after how Settings opens: for directions no setting covers. */
export function placesList(access?: PlaceAccess): string {
  return [SETTINGS_HOW_TO_OPEN, ...PLACES.filter((place) => !access || access.visible(place.id)).map((place) => withId(place, access))].join("\n");
}
const FILLER = new Set(["the", "of", "in", "is", "an", "to", "do", "how", "where", "can", "my", "it", "on", "and", "or", "for", "me", "find"]);

/** The place with this exact id in the UI map, or undefined. Own keys only, so `__proto__` and `constructor` are no ids. */
export function uiPlaceById(id: unknown): UiPlace | undefined {
  return typeof id === "string" ? screensById.get(id) : undefined;
}

function screenLine(place: UiPlace, access?: PlaceAccess): string {
  const notes = [
    ...(place.advanced ? [place.simplePath ? `Shown in Advanced mode only; in Simple mode: ${place.simplePath}.` : "Shown in Advanced mode only."] : []),
    ...(place.advancedSteps ? [`In Advanced mode: ${place.advancedSteps.join(" → ")}.`] : []),
    ...(place.only ? [`Only on ${place.only}.`] : []),
  ];
  if (access?.cards !== false) notes.push(`Id for show_place: ${place.id}.`);
  return [uiPlaceText(place), ...notes].join(" ");
}

/** The words a place card carries for a client that does not draw it: the map's own text, never the model's. */
export function uiPlaceText(place: UiPlace): string {
  return `${place.label}: ${place.position}. Clicks: ${place.steps.join(" → ")}.`;
}

/** The controls, pages and panels outside Settings whose name or words match `query`, best first, with where each is, the
 * clicks from the main screen and when it shows. */
export function findUiPlaces(query: string, limit = 5, access?: PlaceAccess): string[] {
  return findUiPlaceEntries(query, limit, access).map((place) => screenLine(place, access));
}

/** The same search, as the places themselves. */
export function findUiPlaceEntries(query: string, limit = 5, access?: PlaceAccess): UiPlace[] {
  const all = query.toLowerCase().split(/[^\p{L}\p{N}&'-]+/u).filter((word) => word.length > 1);
  const words = all.filter((word) => !FILLER.has(word));
  if (!words.length) return [];
  const phrase = all.join(" ");
  return SCREENS.map((place) => {
    const label = place.label.toLowerCase();
    const labelWords = label.split(/[^\p{L}\p{N}&'-]+/u);
    const extra = place.words ?? [];
    const score = words.reduce((sum, word) => sum + (labelWords.includes(word) ? 4 : extra.includes(word) ? 3 : extra.some((one) => one.includes(word)) || label.includes(word) || place.id.includes(word) ? 1 : 0), label === phrase ? 10 : 0);
    return { place, score };
  }).filter((hit) => hit.score > 0 && (!access || access.visible(hit.place.id))).sort((a, b) => b.score - a.score).slice(0, limit).map((hit) => hit.place);
}
