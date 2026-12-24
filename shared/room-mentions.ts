import { DEVS_TAG } from "./devs-mention.ts";
import { isMentionBoundary, isMentionNameContinuation } from "./mention-boundary.ts";
import { PERSON_TAG } from "./person-mention.ts";
import type { RoomMentionGroup } from "./wire.ts";

/** The most bot ids one send may carry as picks from the @ list. */
export const MENTION_PICKS_MAX = 20;

/** Who a line's @names reach, read the same way in the app and on the host. */
export interface ResolvedMentions<T> {
  /** In the order the line names them: the one bot of a name; among bots that share a name, the ones picked from the @
   * list; and, for a shared name with no pick, every bot of that name. */
  bots: T[];
  /** Each name that several bots share and none of them was picked, as the bots of that name. A person's line with one
   * is refused rather than guessed. */
  ambiguous: T[][];
}

/** `picked`: ids a person chose from the @ list. A pick never adds a bot whose name the line does not @-tag; it only
 * says which of the bots sharing that name was meant. */
export function resolveMentions<T extends { id?: string; name: string; hidden?: boolean }>(
  text: string,
  peers: readonly T[],
  picked: readonly string[] = [],
): ResolvedMentions<T> {
  const candidates = peers
    .filter((peer) => !peer.hidden && peer.name.trim())
    .sort((a, b) => b.name.length - a.name.length);
  const bots: T[] = [];
  const ambiguous: T[][] = [];
  for (let at = text.indexOf("@"); at !== -1; at = text.indexOf("@", at + 1)) {
    if (!isMentionBoundary(text, at)) continue;
    const named = (peer: T) => text.slice(at + 1, at + 1 + peer.name.length).toLowerCase() === peer.name.toLowerCase();
    const hit = candidates.find((peer) => named(peer) && !isMentionNameContinuation(text.slice(at + 1 + peer.name.length)));
    if (!hit) continue;
    const sharing = candidates.filter((peer) => peer.name.toLowerCase() === hit.name.toLowerCase());
    const chosen = sharing.filter((peer) => peer.id !== undefined && picked.includes(peer.id));
    if (sharing.length > 1 && !chosen.length && !ambiguous.some((group) => group[0] === sharing[0])) ambiguous.push(sharing);
    for (const peer of sharing.length > 1 && chosen.length ? chosen : sharing) if (!bots.includes(peer)) bots.push(peer);
  }
  return { bots, ambiguous };
}

/** The tags that reach every member of a room: `@everyone`, and `@room` and `@all`, which mean the same. */
export const ROOM_TAGS = ["everyone", "room", "all"] as const;

const startsWithName = (rest: string, name: string) =>
  rest.slice(0, name.length).toLowerCase() === name.toLowerCase() && !isMentionNameContinuation(rest.slice(name.length));

/** The length of a whole-room tag at the start of `rest` (the text after an at-sign). A member whose name is tagged
 * there and is at least as long ("All", "All Hands") is tagged instead, so a room tag never wakes more than was named. */
export function roomTagAt(rest: string, memberNames: readonly string[] = []): number | undefined {
  const tag = ROOM_TAGS.find((word) => startsWithName(rest, word));
  if (!tag) return undefined;
  return memberNames.some((name) => name.trim().length >= tag.length && startsWithName(rest, name)) ? undefined : tag.length;
}

/** Whether the line tags the whole room anywhere. */
export function tagsWholeRoom(text: string, memberNames: readonly string[] = []): boolean {
  for (let at = text.indexOf("@"); at !== -1; at = text.indexOf("@", at + 1)) {
    if (isMentionBoundary(text, at) && roomTagAt(text.slice(at + 1), memberNames) !== undefined) return true;
  }
  return false;
}

/** A department, or (`custom`) a group a person named for this room, as a room's @ tag: its name, and the room's active
 * members in it. */
export interface RoomDepartment<T> {
  name: string;
  members: T[];
  custom?: true;
}

const NOT_DEPARTMENT_TAGS = new Set<string>([...ROOM_TAGS, PERSON_TAG, DEVS_TAG]);

export const MENTION_GROUPS_MAX = 20;
export const MENTION_GROUP_NAME_MAX = 40;

export const cleanMentionGroupName = (name: string) => name.replace(/^[\s@]+/, "").replace(/\s+/g, " ").trim();

export type MentionGroupNameProblem = "empty" | "long" | "at" | "reserved" | "department" | "member" | "taken";

/** Why a room's group may not take this (cleaned) name, else null. `others`: the names of the room's other groups. */
export function mentionGroupNameProblem(name: string, { departments, members, others }: {
  departments: readonly string[];
  members: readonly { name: string }[];
  others: readonly string[];
}): MentionGroupNameProblem | null {
  if (!name) return "empty";
  if (name.length > MENTION_GROUP_NAME_MAX) return "long";
  if (name.includes("@")) return "at";
  const key = name.toLowerCase();
  const names = (list: readonly string[]) => list.some((one) => one.trim().toLowerCase() === key);
  if (NOT_DEPARTMENT_TAGS.has(key)) return "reserved";
  if (names(departments)) return "department";
  if (names(members.map((member) => member.name))) return "member";
  return names(others) ? "taken" : null;
}

/** The departments that the room's active members are in, then the room's named groups, each a tag
 * that reaches only those members (nobody, for a group with no active member). A department named like a whole-room tag, `@you`, `@devs` or a member is no tag: that
 * name keeps meaning what it means today. The same goes for a group, also one named like a department. */
export function roomDepartments<T extends { id?: string; name: string; section?: string; hidden?: boolean }>(members: readonly T[], groups: readonly RoomMentionGroup[] = []): RoomDepartment<T>[] {
  const available = members.filter((member) => !member.hidden);
  return groupTagsOf(available, available.map(({ name }) => name), groups);
}

/** Also a named group with no member here: its tag reaches nobody, and never turns into a shorter tag that its name
 * starts with ("@All reviewers" as "@All"). */
function groupTagsOf<T extends { id?: string; name: string; section?: string }>(members: readonly T[], activeNames: readonly string[], groups: readonly RoomMentionGroup[]): RoomDepartment<T>[] {
  const departments = departmentsOf(members, activeNames);
  const taken = new Set([...activeNames, ...departments.map(({ name }) => name)].map((name) => name.trim().toLowerCase()));
  const named = groups.flatMap(({ name, memberIds }): RoomDepartment<T>[] => {
    const key = name.trim().toLowerCase();
    if (!key || NOT_DEPARTMENT_TAGS.has(key) || taken.has(key)) return [];
    const inGroup = members.filter((member) => member.id !== undefined && memberIds.includes(member.id));
    taken.add(key);
    return [{ name, members: inGroup, custom: true }];
  });
  return [...departments, ...named];
}

function departmentsOf<T extends { name: string; section?: string }>(members: readonly T[], activeNames: readonly string[]): RoomDepartment<T>[] {
  const taken = new Set(activeNames.map((name) => name.trim().toLowerCase()));
  const byName = new Map<string, RoomDepartment<T>>();
  for (const member of members) {
    const name = member.section?.trim();
    const key = name?.toLowerCase();
    if (!name || !key || NOT_DEPARTMENT_TAGS.has(key) || taken.has(key)) continue;
    const department = byName.get(key) ?? { name, members: [] };
    department.members.push(member);
    byName.set(key, department);
  }
  return [...byName.values()];
}

/** Each department tag in the line, the longest department name first; a member name at least as long wins the at-sign. */
export function departmentTags<T>(text: string, departments: readonly RoomDepartment<T>[], memberNames: readonly string[]): { at: number; department: RoomDepartment<T> }[] {
  const longestFirst = [...departments].sort((a, b) => b.name.length - a.name.length);
  const tags: { at: number; department: RoomDepartment<T> }[] = [];
  for (let at = text.indexOf("@"); at !== -1; at = text.indexOf("@", at + 1)) {
    if (!isMentionBoundary(text, at)) continue;
    const rest = text.slice(at + 1);
    const department = longestFirst.find(({ name }) => startsWithName(rest, name));
    if (!department || memberNames.some((name) => name.trim().length >= department.name.length && startsWithName(rest, name))) continue;
    tags.push({ at, department });
    at += department.name.length;
  }
  return tags;
}

/** Who a room line tags: every active member for a whole-room tag (`wholeRoom`); else the members it names, as
 * resolveMentions reads them, and (`departmentMembers`) each member of a department or a named group it tags. A department tag wins over a
 * shorter member name at the same at-sign ("@Ops Team" over "Ops"). */
export function resolveRoomMentions<T extends { id?: string; name: string; section?: string; hidden?: boolean }>(
  text: string,
  members: readonly T[],
  picked: readonly string[] = [],
  groups: readonly RoomMentionGroup[] = [],
): ResolvedMentions<T> & { departmentMembers: T[]; wholeRoom: boolean } {
  const available = members.filter((member) => !member.hidden);
  const memberNames = available.map(({ name }) => name);
  const departments = roomDepartments(available, groups);
  if (tagsWholeRoom(text, [...memberNames, ...departments.map(({ name }) => name)])) return { bots: available, ambiguous: [], departmentMembers: [], wholeRoom: true };
  const tags = departmentTags(text, departments, memberNames);
  const departmentMembers = [...new Set(tags.flatMap(({ department }) => department.members))];
  return { ...resolveMentions(blankTags(text, tags), available, picked), departmentMembers, wholeRoom: false };
}

// From the last tag back, so that the places of the earlier ones still hold.
const blankTags = (text: string, tags: readonly { at: number; department: { name: string } }[], instead = " ") => tags.reduceRight(
  (line, { at, department: { name } }) => `${line.slice(0, at)}${instead}${line.slice(at + 1 + name.length)}`, text);

/** The line with its department and named group tags blanked out, for a reader that looks for bots' names or a whole-room
 * tag: "@Atlas helpers" is not the bot Atlas, and "@All reviewers" is not "@All". `instead`: what stands for each tag. */
export function withoutGroupTags<T extends { id?: string; name: string; section?: string; hidden?: boolean }>(text: string, members: readonly T[], groups: readonly RoomMentionGroup[] = [], instead?: string): string {
  const available = members.filter((member) => !member.hidden);
  const memberNames = available.map(({ name }) => name);
  return blankTags(text, departmentTags(text, roomDepartments(available, groups), memberNames), instead);
}

/** Every member the line's group tags are meant for, archived ones too: the whole room, or each department and
 * named group it tags, also one whose members here are all archived. resolveRoomMentions says which of them it reaches. */
export function groupTagMembers<T extends { id?: string; name: string; section?: string; hidden?: boolean }>(text: string, members: readonly T[], groups: readonly RoomMentionGroup[] = []): T[] {
  const activeNames = members.filter((member) => !member.hidden).map(({ name }) => name);
  if (tagsWholeRoom(withoutGroupTags(text, members, groups), activeNames)) return [...members];
  return [...new Set(departmentTags(text, groupTagsOf(members, activeNames, groups), activeNames).flatMap(({ department }) => department.members))];
}

/** The `mentions` a send carries: undefined when absent, null when it is not a short list of ids. */
export function parseMentionPicks(value: unknown): string[] | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > MENTION_PICKS_MAX) return null;
  if (!value.every((id) => typeof id === "string" && /^[\w-]{1,128}$/.test(id))) return null;
  return [...new Set(value as string[])];
}
