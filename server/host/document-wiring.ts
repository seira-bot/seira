import type { DocumentCardData, DocumentFrame } from "../../shared/document.ts";
import { GUEST_EDITING } from "../../shared/document-guests.ts";
import type { InternalTriggerContext } from "../app-trigger-host.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import { createGuestSessions, type GuestSessions } from "../documents/guest-sessions.ts";
import { createDocumentPictures } from "../documents/pictures.ts";
import { openDocumentStore, type DocumentStore } from "../documents/store.ts";
import { createDocumentAgentRoutes } from "../routes/document-agent.ts";
import { createDocumentGuestRoutes, type DocumentGuestRoutesDeps } from "../routes/document-guests.ts";
import { createDocumentRoutes } from "../routes/documents.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "../routes/table.ts";
import { serverLine } from "../server-lines.ts";
import type { Store } from "../store.ts";
import { createPictureRelease } from "./picture-release.ts";

export interface DocumentWiringDeps {
  dataDir: string;
  store: Pick<Store, "botByThread" | "groupByThread" | "appendMessage" | "patchMessage" | "messagesFor" | "onChange">;
  emit(frame: DocumentFrame): void;
  /** Marks a conversation as holding outside text, for good. False when it can't hold the mark. */
  markOutside(threadId: string): boolean;
  visible(auth: RequestAuth): VisibleSet;
  person(auth: RequestAuth): string;
  /** The language the chat's lines, and the words a printed page adds, are written in. */
  language?(): string | undefined;
  /** The names the server must never delete. Null while the server starts. */
  kept?(): ReadonlySet<string> | null;
  /** The service where invited people edit a document. Absent where there is none. `sessions` is for tests. */
  guests?: Pick<DocumentGuestRoutesDeps, "person" | "team"> & {
    origin: string;
    credential(): string | null;
    sessions?: Partial<Omit<Parameters<typeof createGuestSessions>[0], "dataDir" | "store" | "ended" | "held">> & { guestsWrite?: boolean };
  };
}

let current: DocumentStore | null = null;
const goneThreads = new Set<string>();
const countsNothing = (card: DocumentCardData) => card.added + card.changed + card.removed === 0;

/** The conversations whose documents keep the picture. Empty while no documents run. */
export function documentThreadsOf(name: string): readonly string[] {
  return current?.threadsUsingPicture(name) ?? [];
}

/** Removes the documents of a deleted conversation. One that goes before documents start is removed at the start. */
export function dropDocumentsOf(threadId: string): void {
  if (!current) return void goneThreads.add(threadId);
  try {
    current.dropThread(threadId);
  } catch (error) {
    console.warn("documents: could not remove the documents of a deleted conversation", error);
  }
}

/** The document store, its routes, and the chat card a bot's change shows. A bot's next change to the same document
 * updates the card when nothing was said after it, so a long piece of writing is one card. */
export function createDocuments(deps: DocumentWiringDeps) {
  const releases = createPictureRelease({
    label: "documents",
    pending: () => store.pendingReleases(),
    done: (name) => store.releaseDone(name),
    holds: (name) => store.pictures().includes(name),
    ...(deps.kept ? { kept: deps.kept } : {}),
  });
  let guests: GuestSessions | null = null;
  const { guestsWrite, ...guestOptions } = deps.guests?.sessions ?? {};
  const store = openDocumentStore(deps.dataDir, { onReleased: releases.schedule, onChanged: (id) => guests?.changed(id), ...(guestsWrite === undefined ? {} : { guestsWrite }) });
  const pictures = createDocumentPictures({
    hasPicture: (threadId, name) => store.hasPicture(threadId, name),
    messages: (threadId) => deps.store.messagesFor(threadId),
    discard: (threadId, name) => store.dropPicture(threadId, name),
  });
  current = store;
  for (const threadId of goneThreads) dropDocumentsOf(threadId);
  goneThreads.clear();
  releases.schedule();
  const cardText = (card: DocumentCardData, created: boolean): string => {
    const language = deps.language?.();
    if (created) return serverLine(language, "server.document.started", { title: card.title });
    return serverLine(language, "server.document.updated", { title: card.title, added: card.added, changed: card.changed, removed: card.removed });
  };
  const threadBots = (threadId: string): readonly string[] => {
    const bot = deps.store.botByThread(threadId);
    return bot ? [bot.id] : deps.store.groupByThread(threadId)?.memberIds ?? [];
  };
  const announce = (documentId: string, threadId: string, seq: number) => deps.emit({ kind: "document.changed", documentId, threadId, documentSeq: seq });
  // One Undo takes back all that a card counts, so a write is counted only on a card whose writes can still be undone.
  const countsOn = (card: DocumentCardData, write: DocumentCardData): boolean => {
    if (card.undone) return false;
    if (card.writeId) return write.writeId !== undefined && store.joinRun(write.writeId, card.writeId);
    return !countsNothing(write) && countsNothing(card);
  };
  const postCard = (input: { threadId: string; from: InternalTriggerContext["from"]; card: DocumentCardData; created: boolean }) => {
    const { threadId, from, card, created } = input;
    const last = deps.store.messagesFor(threadId).at(-1);
    const previous = last?.from?.botId === from.id && last.documentCard?.documentId === card.documentId ? last.documentCard : undefined;
    if (!created && previous && countsOn(previous, card)) {
      const sum = { ...card, writeId: previous.writeId ?? card.writeId, added: previous.added + card.added, changed: previous.changed + card.changed, removed: previous.removed + card.removed };
      deps.store.patchMessage(threadId, last!.id, { text: cardText(sum, false), documentCard: sum });
      return;
    }
    // A write that only renames the document shows no card of its own.
    if (!created && countsNothing(card)) return;
    deps.store.appendMessage(threadId, { role: "bot", kind: "text", text: cardText(card, created), documentCard: card, from: { botId: from.id, name: from.name, color: from.color } });
  };
  const routes = createDocumentRoutes({
    store: () => store, visible: deps.visible, threadBots, person: deps.person, pictures, ...(deps.language ? { language: deps.language } : {}),
    changed: (change) => {
      if ("removed" in change) deps.emit({ kind: "document.deleted", documentId: change.removed.id, threadId: change.removed.threadId });
      else announce(change.state.id, change.state.threadId, change.state.seq);
    },
    undone: ({ writeId, threadId, restored, skipped }) => {
      const row = deps.store.messagesFor(threadId).find((message) => message.documentCard?.writeId === writeId);
      if (row?.documentCard) deps.store.patchMessage(threadId, row.id, { documentCard: { ...row.documentCard, undone: { restored, skipped } } });
    },
  });
  const agentRoutes = createDocumentAgentRoutes({
    store: () => store,
    pictures,
    markOutside: deps.markOutside,
    changed: ({ state, from, writeId, added, changed, removed, created }) => {
      announce(state.id, state.threadId, state.seq);
      postCard({ threadId: state.threadId, from, created: created === true, card: { documentId: state.id, title: state.title, seq: state.seq, ...(writeId ? { writeId } : {}), added, changed, removed } });
    },
  });
  const guestsNews = (documentId: string) => {
    const threadId = store.summary(documentId)?.threadId;
    if (threadId !== undefined) deps.emit({ kind: "document.guests", documentId, threadId });
  };
  if (deps.guests && (guestOptions.on ?? GUEST_EDITING)) {
    const { origin, credential } = deps.guests;
    const guestWrite: DocumentStore["guestWrite"] = (id, input) => {
      const outcome = store.guestWrite(id, input);
      if (outcome.ok) announce(id, outcome.state.threadId, outcome.seq);
      return outcome;
    };
    guests = createGuestSessions({ dataDir: deps.dataDir, store: { ...store, guestWrite }, channel: { origin, credential }, ...guestOptions, ended: guestsNews, held: guestsNews });
  }
  const chatOfOne = (threadId: string) => Boolean(deps.store.botByThread(threadId, true)) && !deps.store.groupByThread(threadId, true);
  const endGuestsWhere = (over: (threadId: string | undefined) => boolean) => {
    for (const documentId of guests?.documents() ?? []) {
      if (!over(store.summary(documentId)?.threadId)) continue;
      try {
        guests!.stop(documentId);
      } catch {
        console.warn("documents: the end of editing by guests could not be saved");
      }
      guestsNews(documentId);
    }
  };
  // Security: a conversation in the Trash shows nobody that guests edit its documents, so they can't any more, and a restore
  // doesn't turn it on again. The server can also stop between the move to the Trash and the end of a session.
  if (guests) {
    deps.store.onChange((change) => { if (change.type === "thread.trashed") endGuestsWhere((threadId) => threadId === change.threadId); });
    endGuestsWhere((threadId) => threadId === undefined || !chatOfOne(threadId));
  }
  const guestRoutes: RouteHandler = deps.guests && guests ? createDocumentGuestRoutes({
    ...deps.guests, guests, store, threadBots, visible: deps.visible, news: guestsNews,
    chatOfOne,
  }) : async () => PASS;
  /** Keeps the open sessions for the next start. The store stays open for whatever still runs in a shutdown. */
  const closeGuests = () => guests?.close();
  return { store, routes, guestRoutes, agentRoutes, closeGuests, close: () => { closeGuests(); releases.stop(); store.close(); } };
}
