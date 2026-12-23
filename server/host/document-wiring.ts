import type { DocumentCardData, DocumentFrame } from "../../shared/document.ts";
import type { InternalTriggerContext } from "../app-trigger-host.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import { openDocumentStore, type DocumentStore } from "../documents/store.ts";
import { createDocumentAgentRoutes } from "../routes/document-agent.ts";
import { createDocumentRoutes } from "../routes/documents.ts";
import type { RequestAuth } from "../request-auth.ts";
import { serverLine } from "../server-lines.ts";
import type { Store } from "../store.ts";

export interface DocumentWiringDeps {
  dataDir: string;
  store: Pick<Store, "botByThread" | "groupByThread" | "appendMessage" | "patchMessage" | "messagesFor">;
  emit(frame: DocumentFrame): void;
  visible(auth: RequestAuth): VisibleSet;
  person(auth: RequestAuth): string;
  /** The language the chat's lines are written in. */
  language?(): string | undefined;
}

let current: DocumentStore | null = null;
const goneThreads = new Set<string>();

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
  const store = openDocumentStore(deps.dataDir);
  current = store;
  for (const threadId of goneThreads) dropDocumentsOf(threadId);
  goneThreads.clear();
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
  const postCard = (input: { threadId: string; from: InternalTriggerContext["from"]; card: DocumentCardData; created: boolean }) => {
    const last = deps.store.messagesFor(input.threadId).at(-1);
    const previous = last?.documentCard;
    if (!input.created && previous?.documentId === input.card.documentId && last!.from?.botId === input.from.id) {
      const card = { ...input.card, added: previous.added + input.card.added, changed: previous.changed + input.card.changed, removed: previous.removed + input.card.removed };
      deps.store.patchMessage(input.threadId, last!.id, { text: cardText(card, false), documentCard: card });
      return;
    }
    deps.store.appendMessage(input.threadId, { role: "bot", kind: "text", text: cardText(input.card, input.created), documentCard: input.card,
      from: { botId: input.from.id, name: input.from.name, color: input.from.color } });
  };
  const routes = createDocumentRoutes({
    store: () => store, visible: deps.visible, threadBots, person: deps.person,
    changed: (change) => {
      if ("removed" in change) deps.emit({ kind: "document.deleted", documentId: change.removed.id, threadId: change.removed.threadId });
      else announce(change.state.id, change.state.threadId, change.state.seq);
    },
  });
  const agentRoutes = createDocumentAgentRoutes({
    store: () => store,
    changed: ({ state, from, added, changed, removed, created }) => {
      announce(state.id, state.threadId, state.seq);
      if (created || added + changed + removed > 0) {
        postCard({ threadId: state.threadId, from, created: created === true, card: { documentId: state.id, title: state.title, seq: state.seq, added, changed, removed } });
      }
    },
  });
  return { store, routes, agentRoutes };
}
