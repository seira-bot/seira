import { basename } from "node:path";

import type { WhiteboardFrame } from "../../shared/whiteboard.ts";
import { saveImageUpload } from "../attachments.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import { threadCarriesAttachment } from "../message-db.ts";
import { createWhiteboardAgentRoutes } from "../routes/whiteboard-agent.ts";
import { createWhiteboardRoutes } from "../routes/whiteboards.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { Store } from "../store.ts";
import { createPictureRelease } from "./picture-release.ts";
import { createWhiteboardHost, type WhiteboardHost } from "./whiteboard-host.ts";
import { createWhiteboardTurns, type WhiteboardTurns } from "./whiteboard-turns.ts";

export interface WhiteboardWiringDeps {
  dataDir: string;
  store: Pick<Store, "botByThread" | "groupByThread" | "bot" | "appendMessage" | "patchMessage" | "messagesFor">;
  emit(frame: WhiteboardFrame): void;
  visible(auth: RequestAuth): VisibleSet;
  person(auth: RequestAuth): string;
  /** Whether a guest drives the turns of a conversation. */
  guestDriven?(threadId: string): boolean;
  /** The names the server must never delete (avatars, banner, routine, calendar and turn files). `null` while the server starts. */
  kept?(): ReadonlySet<string> | null;
  /** Removes a picture that no whiteboard, message or kept file holds any more. Returns true when the file is gone. */
  releasePicture?(name: string): boolean;
}

let live: WhiteboardTurns | null = null;
let current: WhiteboardHost | null = null;
const goneThreads = new Set<string>();

/** The conversations whose boards hold the picture. Empty while no whiteboards run. */
export function boardThreadsOf(name: string): readonly string[] {
  return current?.threadsUsingAttachment(name) ?? [];
}

/** Removes the boards of a deleted conversation. A thread that goes before the whiteboards start is removed at the start. */
export function dropWhiteboardsOf(threadId: string): void {
  if (!current) {
    goneThreads.add(threadId);
    return;
  }
  try {
    current.dropThread(threadId);
  } catch (error) {
    console.warn("whiteboards: could not remove the boards of a deleted conversation", error);
  }
}

/** Ends the claims a bot made during its turn in a conversation. A no-op while no whiteboards run. */
export function endWhiteboardTurn(botId: string, threadId: string): void {
  live?.end(botId, threadId);
}

/** The whiteboard host and its routes. `attachments()` names the pictures a Settings clear of the attachment store must keep. */
export function createWhiteboards(deps: WhiteboardWiringDeps) {
  const releases = createPictureRelease({
    label: "whiteboards",
    pending: () => host.store.pendingReleases(),
    done: (name) => host.store.releaseDone(name),
    holds: (name) => host.usesAttachment(name),
    ...(deps.kept ? { kept: deps.kept } : {}),
    ...(deps.releasePicture ? { release: deps.releasePicture } : {}),
  });
  const host = createWhiteboardHost({
    dataDir: deps.dataDir,
    emit: deps.emit,
    onPurged: releases.schedule,
    onClose: releases.stop,
  });
  current = host;
  for (const threadId of goneThreads) {
    try {
      host.dropThread(threadId);
    } catch (error) {
      console.warn("whiteboards: could not remove the boards of a deleted conversation", error);
    }
  }
  goneThreads.clear();
  releases.schedule();
  const threadBots = (threadId: string): readonly string[] => {
    const bot = deps.store.botByThread(threadId);
    return bot ? [bot.id] : deps.store.groupByThread(threadId)?.memberIds ?? [];
  };
  const turns = createWhiteboardTurns((boardId, botId) => void host.clearClaim(boardId, botId));
  live = turns;
  const undone = ({ writeId, threadId, restored, skipped }: { writeId: string; threadId: string; restored: number; skipped: number }) => {
    const row = deps.store.messagesFor(threadId).find((message) => message.whiteboardCard?.writeId === writeId);
    if (row?.whiteboardCard) deps.store.patchMessage(threadId, row.id, { whiteboardCard: { ...row.whiteboardCard, undone: { restored, skipped } } });
  };
  const attachmentAllowed = (threadId: string, name: string): boolean =>
    threadCarriesAttachment(threadId, name) || host.list(threadId).some((board) => host.store.hasAttachment(board.id, name));
  const routes = createWhiteboardRoutes({ host: () => host, visible: deps.visible, threadBots, person: deps.person, undone, saveImage: async (bytes, mime, uploadId) => basename((await saveImageUpload(bytes, mime, uploadId)).path), attachmentAllowed: (_auth, threadId, name) => attachmentAllowed(threadId, name) });
  const agentRoutes = createWhiteboardAgentRoutes({
    host: () => host,
    turns: () => turns,
    threadBots,
    attachmentAllowed,
    bot: (id) => deps.store.bot(id),
    guestDriven: (threadId) => deps.guestDriven?.(threadId) ?? false,
    postCard: ({ threadId, from, card, text }) => void deps.store.appendMessage(threadId, { role: "bot", kind: "text", text, whiteboardCard: card, from: { botId: from.id, name: from.name, color: from.color } }),
  });
  return { host, routes, agentRoutes, attachments: () => host.store.attachments(), releasePending: releases.schedule };
}
