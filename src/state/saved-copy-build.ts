import { peerLine } from "@/lib/peer-message";
import { botUnreadCount } from "@/lib/bot-unread";
import { roomNeedsSetup } from "@/lib/room-setup";
import { roomThreadWorking } from "@/lib/room-threads";
import {
  SAVED_COPY_FORMAT, SAVED_MESSAGES_MAX, savedCopyKey, savedText,
  type SavedBotRow, type SavedChat, type SavedCopy, type SavedMessage, type SavedOwner, type SavedRoomRow, type SavedSection,
} from "@/lib/saved-copy";
import { sidebarBotStatus } from "@/components/SidebarBotActivity";
import { visibleMessages, type AppState, type Bot, type Group, type Message } from "./store";

type Shown = Pick<AppState, "bots" | "groups" | "sections" | "selectedId" | "pendingQueued">;

function botRow(bot: Bot, queued: AppState["pendingQueued"]): SavedBotRow {
  const { waiting, working, failed } = sidebarBotStatus(bot, queued, visibleMessages(bot));
  return {
    kind: "bot", id: bot.id, name: bot.name, color: bot.color, body: bot.mascotBody ?? null,
    status: waiting ? "waiting" : working ? "working" : failed ? "failed" : "idle", unread: botUnreadCount(bot),
  };
}

function roomRow(group: Group): SavedRoomRow {
  const threads = group.tasks?.map((task) => task.threadId) ?? [group.threadId];
  return {
    kind: "room", id: group.id, name: group.name, unread: group.unread || group.tasks?.some((task) => task.unread) ? 1 : 0,
    status: threads.some((threadId) => roomThreadWorking(group, threadId)) ? "working" : "idle",
  };
}

const messages = new WeakMap<Message, SavedMessage | null>();
/** A masked text costs a scan, so a message that did not change keeps its saved form. */
function savedMessage(message: Message): SavedMessage | null {
  const known = messages.get(message);
  if (known !== undefined) return known;
  let made: SavedMessage | null = null;
  if (message.kind === "text" && message.text?.trim() && !(message.threadRootId && !message.alsoInRoom)) {
    const peer = peerLine(message);
    const text = savedText(peer ? peer.body : message.text).trim();
    if (text) made = {
      id: message.id, mine: message.role === "user" && !peer, name: peer?.name ?? message.from?.name ?? message.sender?.name ?? "",
      color: message.from?.color ?? null, text, at: message.at,
    };
  }
  messages.set(message, made);
  return made;
}

/** A room goes by the bots in it: writing there makes every one of them answer. */
function writableThread(state: Shown, owner: Bot | Group): string | null {
  const members = "memberIds" in owner ? state.bots.filter((bot) => owner.memberIds.includes(bot.id)) : [owner];
  return members.some((bot) => bot.yourAccess === "view") || ("memberIds" in owner && roomNeedsSetup(owner)) ? null : owner.threadId;
}

function openChat(state: Shown): SavedChat | null {
  const owner = state.groups.find((group) => group.id === state.selectedId) ?? state.bots.find((bot) => bot.id === state.selectedId && !bot.hidden);
  if (!owner) return null;
  const kept: SavedMessage[] = [], all = visibleMessages(owner);
  for (let at = all.length - 1; at >= 0 && kept.length < SAVED_MESSAGES_MAX; at -= 1) {
    const message = savedMessage(all[at]!);
    if (message) kept.unshift(message);
  }
  return { ownerId: owner.id, threadId: writableThread(state, owner), name: owner.name, messages: kept };
}

/** The first list read brings one message per chat; the open chat's page follows. A copy made between them would replace a full page with one line. */
export function openChatLoaded(state: Pick<AppState, "bots" | "groups" | "selectedId">): boolean {
  const owner = state.groups.find((group) => group.id === state.selectedId) ?? state.bots.find((bot) => bot.id === state.selectedId);
  return !owner || (owner as Group).switchingTo === undefined && !(owner.hasMore && owner.messages.length < 2);
}

export function buildSavedCopy(state: Shown, owner: SavedOwner, openedAt: number, savedAt: number): SavedCopy {
  const bots = state.bots.filter((bot) => !bot.hidden), rooms = state.groups;
  const names = [...new Set([...(state.sections ?? []), ...bots.map((bot) => bot.section), ...rooms.map((room) => room.section)].filter((name): name is string => Boolean(name)))];
  const section = (name: string | null): SavedSection => ({
    name,
    bots: bots.filter((bot) => (bot.section || null) === name).map((bot) => botRow(bot, state.pendingQueued)),
    rooms: rooms.filter((room) => (room.section || null) === name).map(roomRow),
  });
  return {
    key: savedCopyKey(owner), format: SAVED_COPY_FORMAT, ...owner, openedAt, savedAt,
    sections: [null, ...names].map(section).filter(({ bots, rooms }) => bots.length + rooms.length > 0),
    chat: openChat(state),
  };
}
