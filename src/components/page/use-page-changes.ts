import { useEffect, useMemo, useState } from "react";

import { keepPage, usePageKept, type PageKept } from "@/lib/page-kept";
import { api, ApiError } from "@/state/api";
import type { Message } from "@/state/store";
import { useStoreSelector } from "@/state/store-select";
import type { PageKind } from "./PageBar";

/** A bot's change to a page, from its card in the chat. Without `writeId` it can't be taken back. */
interface PageChange { messageId: string; seq: number; places: number; botId?: string; writeId?: string }

export interface PageChanges {
  /** Changes after this number are new to the person: the page marks what a bot changed since. */
  since: number;
  /** What bots changed and the person has not kept yet, newest last. */
  changes: readonly PageChange[];
  places: number;
  botId?: string;
  busy: boolean;
  failed: boolean;
  /** The last Undo left some places alone, because they changed again after the bot. */
  stayed: boolean;
  keep(): void;
  /** Absent when a change has no way back. */
  undo?: () => void;
}

interface AnyCard { seq: number; writeId?: string; undone?: unknown; added?: number; changed?: number; removed?: number; cells?: number; shape?: number }

function cardOf(message: Message, kind: PageKind, id: string): AnyCard | null {
  if (kind === "document") return message.documentCard?.documentId === id ? message.documentCard : null;
  if (kind === "sheet") return message.sheetCard?.sheetId === id ? message.sheetCard : null;
  return message.whiteboardCard?.boardId === id ? message.whiteboardCard : null;
}

const placesOf = (card: AnyCard) => (card.added ?? 0) + (card.changed ?? 0) + (card.removed ?? 0) + (card.cells ?? 0) + (card.shape ?? 0);

/** A card that grew after `kept` counts only what is new, and has no way back: its undo would take the kept part too. */
export function changesSince(messages: readonly Message[], kind: PageKind, id: string, since: number, kept?: PageKept["card"]): PageChange[] {
  return messages.flatMap((message) => {
    const card = cardOf(message, kind, id);
    if (!card || card.seq <= since || card.undone) return [];
    const joined = kept?.messageId === message.id;
    const places = joined ? Math.max(1, placesOf(card) - kept.places) : placesOf(card);
    return places ? [{ messageId: message.id, seq: card.seq, places, ...(message.from?.botId ? { botId: message.from.botId } : {}), ...(card.writeId && !joined ? { writeId: card.writeId } : {}) }] : [];
  });
}

const NONE: readonly Message[] = [];
const PATHS: Record<PageKind, string> = { document: "documents", sheet: "sheets", whiteboard: "whiteboards" };

/** What bots changed on an open page since the person last kept it. `seq`: the page's change number, once it is open. */
export function usePageChanges(threadId: string, kind: PageKind, id: string, seq: number | undefined): PageChanges {
  const messages = useStoreSelector((state) => [...(state.bots ?? []), ...(state.groups ?? [])].find((one) => one.threadId === threadId)?.messages ?? NONE);
  const owner = useStoreSelector((state) => state.bots?.find((one) => one.threadId === threadId)?.id);
  const kept = usePageKept(id);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const newestCard = useMemo(() => {
    const message = messages.findLast((one) => cardOf(one, kind, id));
    return message && { messageId: message.id, places: placesOf(cardOf(message, kind, id)!) };
  }, [messages, kind, id]);
  useEffect(() => { if (seq !== undefined && kept === undefined) keepPage(id, seq, newestCard); }, [id, seq, kept, newestCard]);
  const since = kept?.seq ?? seq ?? Number.MAX_SAFE_INTEGER;
  const changes = useMemo(() => changesSince(messages, kind, id, since, kept?.card), [messages, kind, id, since, kept]);
  const last = changes.at(-1);
  const [stayed, setStayed] = useState(false);
  const newest = newestCard?.messageId;
  useEffect(() => { setFailed(false); setStayed(false); }, [id, newest]);

  const undo = async () => {
    setBusy(true);
    setFailed(false);
    let skipped = 0;
    try {
      // Newest first, so each one finds the page as its change left it.
      for (const change of [...changes].reverse()) {
        const answer = await api<{ skipped?: number } | undefined>(`/api/${PATHS[kind]}/writes/${encodeURIComponent(change.writeId!)}/undo`, { method: "POST" }).catch((error: unknown) => {
          if (!(error instanceof ApiError && error.body?.code === "already_undone")) throw error;
          return undefined;
        });
        skipped += answer?.skipped ?? 0;
      }
    } catch {
      setFailed(true);
    } finally {
      setStayed(skipped > 0);
      setBusy(false);
    }
  };
  return {
    since, changes, places: changes.reduce((sum, change) => sum + change.places, 0), busy, failed, stayed,
    ...(last?.botId ?? owner ? { botId: last?.botId ?? owner } : {}),
    keep: () => { setStayed(false); if (last) keepPage(id, last.seq, newestCard); },
    ...(changes.length && changes.every((change) => change.writeId) ? { undo: () => void undo() } : {}),
  };
}
