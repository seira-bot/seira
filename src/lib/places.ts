import { useEffect, useState } from "react";
import type { CloudSwatch } from "../../electron/cloud-list.mjs";
import type { RailPlace, RailState } from "../../electron/cloud-rail.mjs";
import type { PlaceColorOutcome } from "../../electron/place-look.mjs";
import type { CloudRemoveOutcome } from "../../electron/cloud-account.mjs";
import type { PlaceIcon } from "../../electron/rail-arrange.mjs";
import { ipcErrorText } from "@/lib/cloud-send";
import { t } from "@/lib/i18n";

const NONE: RailState = { places: [], add: { cloud: false, link: false, address: false } };
let current: RailState = NONE;
let started = false;
const listeners = new Set<(state: RailState) => void>();

function bridge() {
  const workspaces = typeof window === "undefined" || window.ogb?.remoteClient?.active ? undefined : window.ogb?.workspaces;
  return workspaces?.places ? workspaces : undefined;
}

/** Main's list again (it changed, or the window came back): every rail and switcher on the page sees the same one. */
export function refreshPlaces(): Promise<void> {
  const workspaces = bridge();
  if (!workspaces?.places) return Promise.resolve();
  return workspaces.places().then((next) => {
    current = next && Array.isArray(next.places) ? next : NONE;
    for (const listener of listeners) listener(current);
  }, () => {});
}

function start() {
  if (started) return;
  started = true;
  bridge()?.onChanged?.(() => void refreshPlaces());
  window.addEventListener("focus", () => void refreshPlaces());
  void refreshPlaces();
}

/** The rail's places as main lists them for this page: none in a browser, on an older app, on a server's own page, or with
 * fewer than two places. */
export function usePlaces(): RailState {
  const [state, setState] = useState<RailState>(current);
  useEffect(() => {
    if (!bridge()) return;
    listeners.add(setState);
    start();
    setState(current);
    return () => { listeners.delete(setState); };
  }, []);
  return state;
}

/** A place's colour, chosen in its menu on the window's rail: main saves it (on the Admin for a Cloud) whatever that
 * place's server runs, and the circle shows it once the list is read again. */
export async function recolorPlace(id: string, swatch: CloudSwatch | null): Promise<PlaceColorOutcome> {
  const answer = await bridge()?.recolor?.(id, swatch).catch(() => null);
  if (!answer) return "failed";
  if (answer.outcome === "saved") void refreshPlaces();
  return answer.outcome;
}

/** The places' order, from a drag or a menu row (all their ids), or null for the default order: main saves it on this
 * device and the list refreshes. */
export async function arrangePlaces(ids: string[] | null): Promise<"saved" | "failed"> {
  const answer = await bridge()?.arrange?.(ids).catch(() => null);
  if (answer?.outcome !== "saved") return "failed";
  void refreshPlaces();
  return "saved";
}

/** A place's icon in place of its letters, from its menu; null brings the letters back. */
export async function setPlaceIcon(id: string, key: PlaceIcon | null): Promise<"saved" | "failed"> {
  const answer = await bridge()?.icon?.(id, key).catch(() => null);
  if (answer?.outcome !== "saved") return "failed";
  void refreshPlaces();
  return "saved";
}

/** The place's neighbours that share its group, in the rail's order. */
export const groupOf = (places: readonly RailPlace[], id: string): RailPlace[] => {
  const at = places.find((place) => place.id === id);
  return at ? places.filter((place) => place.group === at.group) : [];
};

/** All ids once `id` sits at `toIndex` of its own group (0 is first); the other groups keep their places. */
export function movedOrder(places: readonly RailPlace[], id: string, toIndex: number): string[] {
  const group = groupOf(places, id).map((place) => place.id);
  const from = group.indexOf(id);
  if (from === -1) return places.map((place) => place.id);
  const to = Math.max(0, Math.min(group.length - 1, toIndex));
  const next = group.filter((entry) => entry !== id);
  next.splice(to, 0, id);
  const queue = [...next], inGroup = new Set(group), anchor = places.find((place) => place.id === id)!.group;
  return places.map((place) => (place.group === anchor && inGroup.has(place.id) ? queue.shift()! : place.id));
}

/** The places listed by `ids`; a place the ids do not name keeps its turn after them. */
export function placesInOrder(places: readonly RailPlace[], ids: readonly string[]): RailPlace[] {
  const byId = new Map(places.map((place) => [place.id, place]));
  const named = ids.flatMap((id) => { const place = byId.get(id); return place ? [place] : []; });
  return [...named, ...places.filter((place) => !ids.includes(place.id))];
}

/** One step up (-1) or down (1) inside the place's group; the same order when it is already at that end. */
export function moveWithinGroup(places: readonly RailPlace[], id: string, delta: -1 | 1): string[] {
  const at = groupOf(places, id).findIndex((place) => place.id === id);
  return movedOrder(places, id, at + delta);
}

/** Remove from list, from a circle's menu once the person said yes: main takes that Cloud off their list on the Admin, and
 * the circle goes with main's next list. An older app (no such channel) answers `unsupported`. */
export async function removePlace(id: string): Promise<CloudRemoveOutcome> {
  const remove = bridge()?.remove;
  if (!remove) return "unsupported";
  const answer = await remove(id).catch(() => null);
  if (!answer) return "failed";
  if (answer.outcome === "removed" || answer.outcome === "gone") void refreshPlaces();
  return answer.outcome;
}

/** True once main started it for that place, else main's own words for why not. */
async function startFor(id: string, start: ((id: string) => Promise<unknown>) | undefined, failed: string): Promise<true | string> {
  if (!start) return failed;
  try {
    await start(id);
    return true;
  } catch (cause) {
    return ipcErrorText(cause) ?? failed;
  }
}

/** Make … my home, from a server's menu: main starts moving this computer's bots there. */
export async function makeHome(id: string): Promise<true | string> {
  const outcome = await startFor(id, bridge()?.makeHome, t("rail.makeHomeFailed"));
  if (outcome === true) void refreshPlaces();
  return outcome;
}

/** Copy signed-in sites…, from a server's menu: main opens the app's own window, where every choice is made. */
export const copySites = (id: string): Promise<true | string> => startFor(id, bridge()?.copySites, t("rail.copySitesFailed"));

/** Whether a rail of places stands beside this page: the window's own (main says so: `beside`), or one drawn on it from a
 * list main gave it (two places or more). */
export const railShown = (state: RailState): boolean => state.beside === true || state.places.length > 0;

/** This computer's circle: This computer, or a workspace of its own (a profile) under its own name. */
export function computerName(place: Pick<RailPlace, "profile"> & Partial<Pick<RailPlace, "named" | "name">>): string {
  return place.profile && place.named && place.name ? place.name : t("rail.thisComputer");
}

/** A new workspace's first name: Work, then Personal, then Workspace 2, 3 and on, whichever no place here has yet. */
export function suggestedLocalName(taken: readonly string[]): string {
  const used = new Set(taken.map((name) => name.toLocaleLowerCase()));
  const free = (name: string) => !used.has(name.toLocaleLowerCase());
  for (const name of [t("rail.localWork"), t("rail.localPersonal")]) if (free(name)) return name;
  for (let count = 2; ; count++) { const name = t("rail.localNumbered", { count }); if (free(name)) return name; }
}

/** A new workspace of this computer's own, from ＋: main makes it and opens it next. "unavailable": this computer can't
 * hold one now, and ＋ reads main's choices again. */
export async function createLocal(name: string, color: CloudSwatch | null): Promise<"made" | "name" | "taken" | "full" | "unavailable" | "failed"> {
  const answer = await bridge()?.local?.create(name, color).catch(() => null);
  if (!answer) return "failed";
  if (answer.outcome === "made" || answer.outcome === "unavailable") void refreshPlaces();
  return answer.outcome;
}

/** A workspace's new name or colour, from its circle's menu. */
export async function editLocal(id: string, changes: { name: string } | { color: CloudSwatch | null }): Promise<"saved" | "name" | "taken" | "failed"> {
  const answer = await bridge()?.local?.edit(id, changes).catch(() => null);
  if (!answer) return "failed";
  if (answer.outcome === "saved") void refreshPlaces();
  return answer.outcome === "saved" || answer.outcome === "name" || answer.outcome === "taken" ? answer.outcome : "failed";
}

/** A server's new name, from its circle's menu: main saves it in this app's own record and the list refreshes. */
export async function renameServer(id: string, name: string): Promise<"saved" | "name" | "taken" | "failed"> {
  const answer = await bridge()?.rename?.(id, name).catch(() => null);
  if (!answer) return "failed";
  if (answer.outcome === "saved") void refreshPlaces();
  return answer.outcome === "saved" || answer.outcome === "name" || answer.outcome === "taken" ? answer.outcome : "failed";
}

/** Removes a workspace from this computer, once the person said yes in its circle's menu. */
export async function removeLocal(id: string): Promise<"removed" | "failed"> {
  const answer = await bridge()?.local?.remove(id).catch(() => null);
  if (answer?.outcome === "removed" || answer?.outcome === "gone") { void refreshPlaces(); return "removed"; }
  return "failed";
}

/** A circle's letters: the first of up to two words, so "Client A" is CA and "Acme" is A. */
export function placeInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const first = (word: string | undefined) => (word ? Array.from(word)[0] ?? "" : "");
  return (first(words[0]) + (words.length > 1 ? first(words[1]) : "")).toLocaleUpperCase();
}

export type { RailPlace, RailState };
