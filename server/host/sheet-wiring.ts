import type { SheetCardData, SheetFrame } from "../../shared/sheet.ts";
import type { InternalTriggerContext } from "../app-trigger-host.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import { openSheetStore, type SheetStore } from "../sheets/store.ts";
import { createSheetAgentRoutes } from "../routes/sheet-agent.ts";
import { createSheetRoutes } from "../routes/sheets.ts";
import type { RequestAuth } from "../request-auth.ts";
import { serverLine } from "../server-lines.ts";
import type { Store } from "../store.ts";

export interface SheetWiringDeps {
  dataDir: string;
  store: Pick<Store, "botByThread" | "groupByThread" | "appendMessage" | "patchMessage" | "messagesFor">;
  emit(frame: SheetFrame): void;
  visible(auth: RequestAuth): VisibleSet;
  person(auth: RequestAuth): string;
  /** The language the chat's lines are written in. */
  language?(): string | undefined;
}

let current: SheetStore | null = null;
const goneThreads = new Set<string>();

/** Removes the sheets of a deleted conversation. One that goes before sheets start is removed at the start. */
export function dropSheetsOf(threadId: string): void {
  if (!current) return void goneThreads.add(threadId);
  try {
    current.dropThread(threadId);
  } catch (error) {
    console.warn("sheets: could not remove the sheets of a deleted conversation", error);
  }
}

/** The sheet store, its routes, and the chat card a bot's change shows. A bot's next change to the same sheet updates the
 * card when nothing was said after it, so filling a sheet in steps is one card. */
export function createSheets(deps: SheetWiringDeps) {
  const store = openSheetStore(deps.dataDir);
  current = store;
  for (const threadId of goneThreads) dropSheetsOf(threadId);
  goneThreads.clear();
  const cardText = (card: SheetCardData, created: boolean): string => {
    const language = deps.language?.();
    if (created) return serverLine(language, "server.sheet.started", { title: card.title });
    return serverLine(language, "server.sheet.updated", { title: card.title, cells: card.cells });
  };
  const threadBots = (threadId: string): readonly string[] => {
    const bot = deps.store.botByThread(threadId);
    return bot ? [bot.id] : deps.store.groupByThread(threadId)?.memberIds ?? [];
  };
  const announce = (sheetId: string, threadId: string, seq: number) => deps.emit({ kind: "sheet.changed", sheetId, threadId, sheetSeq: seq });
  const postCard = (input: { threadId: string; from: InternalTriggerContext["from"]; card: SheetCardData; created: boolean }) => {
    const last = deps.store.messagesFor(input.threadId).at(-1);
    const previous = last?.sheetCard;
    if (!input.created && previous?.sheetId === input.card.sheetId && last!.from?.botId === input.from.id) {
      const card = { ...input.card, cells: previous.cells + input.card.cells, shape: previous.shape + input.card.shape };
      deps.store.patchMessage(input.threadId, last!.id, { text: cardText(card, false), sheetCard: card });
      return;
    }
    deps.store.appendMessage(input.threadId, { role: "bot", kind: "text", text: cardText(input.card, input.created), sheetCard: input.card,
      from: { botId: input.from.id, name: input.from.name, color: input.from.color } });
  };
  const routes = createSheetRoutes({
    store: () => store, visible: deps.visible, threadBots, person: deps.person,
    changed: (change) => {
      if ("removed" in change) deps.emit({ kind: "sheet.deleted", sheetId: change.removed.id, threadId: change.removed.threadId });
      else announce(change.state.id, change.state.threadId, change.state.seq);
    },
  });
  const agentRoutes = createSheetAgentRoutes({
    store: () => store,
    changed: ({ state, from, cells, shape, created }) => {
      announce(state.id, state.threadId, state.seq);
      if (created || cells + shape > 0) {
        postCard({ threadId: state.threadId, from, created: created === true, card: { sheetId: state.id, title: state.title, seq: state.seq, cells, shape } });
      }
    },
  });
  return { store, routes, agentRoutes };
}
