/**
 * The design follows Hermes Agent's desktop group chat (MIT), ported to this
 * room model rather than copied.
 */
import { isMentionBoundary, isMentionNameContinuation } from "./mention-boundary.ts";
import { ROOM_TAGS, resolveMentions, resolveRoomMentions, withoutGroupTags } from "./room-mentions.ts";
import type { RoomHold, RoomMentionGroup } from "./wire.ts";

const STOP_WINDOW = 2;
const STOP_WORDS = new Set(["stop", "halt", "pause"]);
const OBJECT_STARTERS = new Set(["this", "that", "these", "those", "the", "a", "an", "my", "our", "your", "his", "her", "their", "its"]);
const OWN_WORK_OR_URGENCY = new Set(["now", "please", "right", "immediately", "asap", "work", "task", "job", "turn", "run", "reply"]);

export type HoldDirective = {
  hold: string[];
  holdAll: boolean;
  release: string[];
  releaseAll: boolean;
};

export function maskQuotedAndCode(value: string): string {
  const mentionsOnly = (span: string): string => (span.match(/@[\p{L}\p{N}._-]+/gu) ?? []).join(" ") || "quoted";
  const kept: string[] = [];
  let fence = "";
  for (const line of value.split("\n")) {
    if (fence) {
      const closing = line.trim().startsWith(fence);
      kept.push(closing ? "" : mentionsOnly(line));
      if (closing) fence = "";
      continue;
    }
    const opened = /^\s*(`{3,}|~{3,})/.exec(line);
    if (opened) {
      fence = opened[1]!;
      continue;
    }
    if (/^\s*>/.test(line)) {
      kept.push(mentionsOnly(line));
      continue;
    }
    // Typographic quotes too: smart-quote substitution rewrites straight ones.
    kept.push(line.replace(/`[^`\n]*`/g, mentionsOnly).replace(/["“”][^"“”\n]*["“”]/g, mentionsOnly));
  }
  return kept.join("\n");
}

export function stopWordPlacement(text: string): "adjacent" | "distant" | null {
  const tokens = maskQuotedAndCode(text).toLowerCase().match(/@[\p{L}\p{N}._-]+|[\p{L}\p{N}_-]+/gu) ?? [];
  const mentions: number[] = [];
  const stops: number[] = [];
  const takesObject = (index: number) => {
    const next = tokens[index + 1];
    const after = tokens[index + 2];
    return next !== undefined && OBJECT_STARTERS.has(next) && after !== undefined && !after.startsWith("@") && !OWN_WORK_OR_URGENCY.has(after);
  };
  tokens.forEach((token, index) => {
    if (token.startsWith("@")) mentions.push(index);
    else if (STOP_WORDS.has(token) && !takesObject(index)) stops.push(index);
  });
  if (stops.some((stop) => mentions.some((mention) => Math.abs(stop - mention) <= STOP_WINDOW))) return "adjacent";
  return stops.length ? "distant" : null;
}

// Beyond English: the words of the app's own Stop buttons in its language packs ("chat.stop", "vm.safety.stop", "room.holds.stop").
const STOP_COMMANDS = new Set(["stop", "halt", "cancel", "abort", "stopp", "stoppen", "detener", "arrêter", "रोकें", "interrompi", "ferma", "停止",
  "중지", "멈추기", "zatrzymaj", "parar", "стоп", "остановить", "durdur", "зупинити", "dừng"]);
const STOP_FILLERS = new Set(["now", "please", "right", "immediately", "asap", "it", "that", "this", "everything", "all", "alles", "bitte", "sofort", "jetzt",
  "todo", "ahora", "tout", "maintenant", "tutto", "ora", "subito", "tudo", "agora", "wszystko", "teraz", "всё", "все", "сейчас", "пожалуйста", "зараз",
  "hepsini", "şimdi", "lütfen"]);

/** `ownName`: the bot it was sent to, which may be tagged. A tag of anyone else is a message about them, not a stop. */
export function isStopCommand(text: string, ownName?: string): boolean {
  const line = maskQuotedAndCode(text).normalize("NFC").toLowerCase();
  const untagged = ["everyone", ...(ownName ? [ownName.normalize("NFC").toLowerCase()] : [])].reduce((rest, name) => rest.split(`@${name}`).join(" "), line);
  const words = untagged.match(/[\p{L}\p{M}\p{N}_-]+/gu) ?? [];
  return words.some((word) => STOP_COMMANDS.has(word)) && words.every((word) => STOP_COMMANDS.has(word) || STOP_FILLERS.has(word));
}

export function addressesEveryone(text: string): boolean {
  const surface = maskQuotedAndCode(text);
  for (const word of ROOM_TAGS) {
    for (let at = surface.indexOf("@"); at !== -1; at = surface.indexOf("@", at + 1)) {
      const candidate = surface.slice(at + 1, at + 1 + word.length);
      if (
        isMentionBoundary(surface, at) &&
        candidate.toLocaleLowerCase() === word &&
        !isMentionNameContinuation(surface.slice(at + 1 + word.length))
      ) return true;
    }
  }
  return false;
}

const RESUME_WORDS = new Set(["resume", "retomar", "retome"]);
const RESUME_TAIL = new Set(["all", "everyone", "please", "todos", "por", "favor"]);

function isBareResume(text: string): boolean {
  const words = maskQuotedAndCode(text).toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? [];
  return words.length > 0 && RESUME_WORDS.has(words[0]!) && words.slice(1).every((word) => RESUME_TAIL.has(word));
}

/** A stop word far from every mention changes nothing: re-dispatching a bot the person just stopped is the one mistake to avoid.
 * `tagged`: the members that the line's department and named group tags reach. */
export function classifyHoldDirective(text: string, mentioned: readonly string[], tagged: readonly string[] = []): HoldDirective {
  const everyone = addressesEveryone(text);
  const stop = stopWordPlacement(text);
  if (stop === "adjacent") return { hold: [...new Set([...mentioned, ...tagged])], holdAll: everyone, release: [], releaseAll: false };
  return {
    hold: [],
    holdAll: false,
    release: stop === "distant" ? [] : [...mentioned],
    releaseAll: stop === null && (everyone || isBareResume(text)),
  };
}

export type HoldChange = {
  holds: Record<string, RoomHold>;
  held: string[];
  released: string[];
};

export function applyHoldDirective(
  holds: Record<string, RoomHold> | undefined,
  directive: HoldDirective,
  memberIds: readonly string[],
  at: number,
): HoldChange {
  const prior = holds ?? {};
  if (directive.releaseAll) {
    const released = Object.keys(prior);
    return { holds: released.length ? {} : prior, held: [], released };
  }
  let next = prior;
  const held: string[] = [];
  const released: string[] = [];
  const toHold = directive.holdAll ? memberIds : directive.hold.filter((id) => memberIds.includes(id));
  for (const id of toHold) {
    if (next[id]) continue;
    if (next === prior) next = { ...prior };
    next[id] = { at };
    held.push(id);
  }
  for (const id of directive.release) {
    if (!next[id]) continue;
    if (next === prior) next = { ...prior };
    delete next[id];
    released.push(id);
  }
  return { holds: next, held, released };
}

/** The line with each department and named group tag as one mention, so that the words of a name ("@Pit Stop", "@Night
 * shift on call") are not read as the person's own. */
export function lineForHolds(text: string, members: readonly { id: string; name: string; section?: string; hidden?: boolean }[], groups?: readonly RoomMentionGroup[]): string {
  return withoutGroupTags(text, members, groups, "@_");
}

/** The holds a person's room line leaves: who it stops and who it brings back. `members` are the room's active bots. A
 * department or named group tag next to a stop word stops its bots; without one it brings nobody back, since the tag
 * skips a stopped bot. */
export function holdChangeForLine(
  text: string,
  members: readonly { id: string; name: string; section?: string }[],
  holds: Record<string, RoomHold> | undefined,
  picked: readonly string[] | undefined,
  at: number,
  groups: readonly RoomMentionGroup[] = [],
): HoldChange {
  const mentioned = resolveMentions(withoutGroupTags(text, members, groups), members, picked).bots.map((bot) => bot.id);
  const tagged = resolveRoomMentions(text, members, picked, groups).departmentMembers.map((bot) => bot.id);
  return applyHoldDirective(holds, classifyHoldDirective(lineForHolds(text, members, groups), mentioned, tagged), members.map((bot) => bot.id), at);
}
