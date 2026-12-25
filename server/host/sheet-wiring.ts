import type { SheetCardData, SheetFrame, SheetState } from "../../shared/sheet.ts";
import type { InternalTriggerContext } from "../app-trigger-host.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import { openSheetStore, type SheetMade, type SheetStore } from "../sheets/store.ts";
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
 * card when nothing was said after it and nobody else wrote in between, so filling a sheet in steps is one card, and one
 * Undo. */
export function createSheets(deps: SheetWiringDeps) {
  const store = openSheetStore(deps.dataDir);
  current = store;
  for (const threadId of goneThreads) dropSheetsOf(threadId);
  goneThreads.clear();
  const cardText = (card: SheetCardData, created: boolean): string => {
    const language = deps.language?.();
    if (created) return serverLine(language, "server.sheet.started", { title: card.title });
    return serverLine(language, card.cells === 1 ? "server.sheet.updatedOne" : "server.sheet.updated", { title: card.title, cells: card.cells });
  };
  const threadBots = (threadId: string): readonly string[] => {
    const bot = deps.store.botByThread(threadId);
    return bot ? [bot.id] : deps.store.groupByThread(threadId)?.memberIds ?? [];
  };
  const announce = (sheetId: string, threadId: string, seq: number) => deps.emit({ kind: "sheet.changed", sheetId, threadId, sheetSeq: seq });
  type CardInput = { state: SheetState; from: InternalTriggerContext["from"]; cells: number; shape: number; created?: boolean; made?: SheetMade };
  const postNew = ({ state, from, cells, shape, created, made }: CardInput) => {
    const writeId = made ? store.keep(state, made) : null;
    const card: SheetCardData = { sheetId: state.id, title: state.title, seq: state.seq, cells, shape, ...(writeId ? { writeId } : {}) };
    deps.store.appendMessage(state.threadId, { role: "bot", kind: "text", text: cardText(card, created === true), sheetCard: card, from: { botId: from.id, name: from.name, color: from.color } });
  };
  const postCard = (input: CardInput) => {
    const { state, cells, shape, made } = input;
    // A change of widths alone shows no card of its own.
    const quiet = !input.created && cells + shape === 0;
    const last = deps.store.messagesFor(state.threadId).at(-1), previous = last?.sheetCard;
    if (last && previous && !input.created && previous.sheetId === state.id && last.from?.botId === input.from.id && !previous.undone) {
      const empty = previous.cells + previous.shape === 0;
      const joined = made && (empty || previous.writeId) ? store.keep(state, made, previous.writeId) : null;
      // A card has one Undo for all it shows, so what can't be joined to it gets its own.
      if (joined || empty) {
        if (quiet && empty) return;
        const card: SheetCardData = { sheetId: state.id, title: state.title, seq: state.seq, cells: previous.cells + cells, shape: previous.shape + shape, ...(joined ? { writeId: joined } : {}) };
        deps.store.patchMessage(state.threadId, last.id, { text: cardText(card, false), sheetCard: card });
        return;
      }
    }
    if (!quiet) postNew(input);
  };
  const undone = ({ writeId, threadId, restored, skipped }: { writeId: string; threadId: string; restored: number; skipped: number }) => {
    const row = deps.store.messagesFor(threadId).find((message) => message.sheetCard?.writeId === writeId);
    if (row?.sheetCard) deps.store.patchMessage(threadId, row.id, { sheetCard: { ...row.sheetCard, undone: { restored, skipped } } });
  };
  const routes = createSheetRoutes({
    store: () => store, visible: deps.visible, threadBots, person: deps.person, undone,
    changed: (change) => {
      if ("removed" in change) deps.emit({ kind: "sheet.deleted", sheetId: change.removed.id, threadId: change.removed.threadId });
      else announce(change.state.id, change.state.threadId, change.state.seq);
    },
  });
  const agentRoutes = createSheetAgentRoutes({
    store: () => store,
    changed: (change) => {
      announce(change.state.id, change.state.threadId, change.state.seq);
      postCard(change);
    },
  });
  return { store, routes, agentRoutes };
}
