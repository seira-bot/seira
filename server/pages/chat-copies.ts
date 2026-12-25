// Read-only copies of a chat's documents and sheets, shared as Estates: which page shows each one, who can open it, and
// publishing it again to the same link.
import { DOCUMENT_ID_PATTERN } from "../../shared/document.ts";
import type { EstateAccess } from "../../shared/estate-access.ts";
import type { CopyAudience, CopyOrigin, ShareState } from "../../shared/shared-copy.ts";
import { SHEET_ID_PATTERN } from "../../shared/sheet.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import type { DocumentStore } from "../documents/store.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { SheetStore } from "../sheets/store.ts";
import type { Store } from "../store.ts";
import { copyPage, CopyTooBig } from "./copy-page.ts";
import type { PageOutcome, PagePublisher, PublishInput } from "./publisher.ts";
import type { PublishedPageRecord } from "./store.ts";

/** Where the documents and sheets are, and who may see and change them. */
export interface ChatOriginals {
  documents: Pick<DocumentStore, "summary" | "get"> | null;
  sheets: Pick<SheetStore, "summary" | "get"> | null;
  store: Pick<Store, "botByThread" | "groupByThread">;
  visible(auth: RequestAuth): VisibleSet;
  /** The language the conversation reads in: dates and numbers in a copy follow it. */
  language(threadId: string): string | undefined;
  /** Someone other than this server's owner drives the conversation's turn. */
  guestDriven(threadId: string): boolean;
  /** Marks a conversation as holding outside text. False when it can't hold the mark. */
  markOutside(threadId: string): boolean;
}

/** `changed`: the original, or its link, is no longer the one the person looked at. */
export type CopyOutcome = PageOutcome & Pick<ShareState, "masked" | "cut" | "check"> & { code?: "copy_changed" | "copy_too_big" };

export function copyOrigin(id: string): CopyOrigin | null {
  if (DOCUMENT_ID_PATTERN.test(id)) return { kind: "document", id };
  return SHEET_ID_PATTERN.test(id) ? { kind: "sheet", id } : null;
}

const sourceOf = ({ kind, id }: CopyOrigin) => `${kind}:${id}`;
const CHANGED: CopyOutcome = { status: 409, code: "copy_changed", text: "It changed while you were sharing it. Look at it again, then share it." };

export function createChatCopies(originals: ChatOriginals, pages: {
  publisher: Pick<PagePublisher, "publishFiles" | "unpublish" | "copyAt">;
  record(pageId: string): PublishedPageRecord | null;
  /** Who a new page can be for, the default first; empty while nothing can publish. */
  choices(): CopyAudience[];
  currentAccess(records: readonly PublishedPageRecord[]): Promise<Map<string, EstateAccess | "unknown">>;
  online(record: PublishedPageRecord): boolean;
  shareUrl(record: PublishedPageRecord): string | null;
}) {
  const { publisher } = pages;
  const summary = ({ kind, id }: CopyOrigin) => (kind === "document" ? originals.documents : originals.sheets)?.summary(id) ?? null;
  const whole = ({ kind, id }: CopyOrigin) => (kind === "document" ? originals.documents : originals.sheets)?.get(id) ?? null;
  const threadBots = (threadId: string): readonly string[] => {
    const bot = originals.store.botByThread(threadId);
    return bot ? [bot.id] : originals.store.groupByThread(threadId)?.memberIds ?? [];
  };
  /** The page a person is shown for the original: one whose link doesn't open from here counts as none, so they see who
   * can open the next one before they share it. */
  const shown = (origin: CopyOrigin): PublishedPageRecord | null => {
    const { page } = publisher.copyAt(sourceOf(origin));
    return page && pages.online(page) ? page : null;
  };

  return {
    summary, threadBots, visible: originals.visible, guestDriven: originals.guestDriven,
    /** Whether the document or sheet a page was made from is still in its conversation. */
    hasOriginal: (copyOf: NonNullable<PublishedPageRecord["copyOf"]>): boolean => summary(copyOf)?.threadId === copyOf.threadId,
    /** Whether this page is a copy of a document or sheet. */
    shows: (pageId: string): boolean => pages.record(pageId)?.copyOf !== undefined,

    async state(origin: CopyOrigin): Promise<ShareState> {
      const page = shown(origin), { left } = publisher.copyAt(sourceOf(origin));
      const choices = pages.choices();
      if (!page?.copyOf) return { copy: null, choices, ...(left ? { elsewhere: left.url } : {}) };
      const shareUrl = pages.shareUrl(page);
      const access = page.audience ?? (await pages.currentAccess([page])).get(page.pageId) ?? "unknown";
      return { choices, copy: { pageId: page.pageId, url: page.url, seq: page.copyOf.seq, sharedAt: page.updatedAt, access,
        ...(shareUrl ? { shareUrl } : {}), ...(page.uncertain ? { uncertain: true as const } : {}) } };
    },

    /** Publishes the original as it is now, to the link it already has or to a new one. `seen`: what the person looked at
     * when they chose to; a bot's own publish has none. */
    async publish(origin: CopyOrigin, input: Pick<PublishInput, "threadId" | "post" | "call"> & { botId?: string; seen?: { seq: number; pageId?: string; access?: CopyAudience } }): Promise<CopyOutcome> {
      const { threadId, seen } = input, original = whole(origin), bots = threadBots(threadId);
      if (!original || original.threadId !== threadId || !bots.length) return { status: 404, text: `There is no such ${origin.kind} in this conversation.` };
      // Security: a bot can open the link it gets, so its publish counts as a read of what a guest wrote.
      if (input.botId && "guestWrote" in original && original.guestWrote && !originals.markOutside(threadId)) return { status: 403, text: "Someone from outside wrote in this document, so a bot can't publish it in this conversation. The person can, with Share." };
      const page = shown(origin);
      // Security: nothing goes online that the person has not seen, or for other people than the ones they were shown.
      if (seen && (seen.seq !== original.seq || seen.pageId !== page?.pageId || (seen.access && (page || !pages.choices().includes(seen.access))))) return CHANGED;
      let built;
      try {
        built = copyPage(original, originals.language(threadId));
      } catch (error) {
        if (!(error instanceof CopyTooBig)) throw error;
        return { status: 413, code: "copy_too_big", text: `This ${origin.kind} is too big to share as a page.` };
      }
      const { createdBy } = original;
      const outcome = await publisher.publishFiles({ ...built, threadId, post: input.post, ...(input.call ? { call: input.call } : {}),
        botId: input.botId ?? (createdBy.kind === "bot" && bots.includes(createdBy.id) ? createdBy.id : bots[0]!),
        source: sourceOf(origin), copyOf: { ...origin, threadId, seq: original.seq },
        ...(seen?.access === "invited" || seen?.access === "team" ? { access: seen.access } : {}) });
      return { ...outcome, ...(built.masked ? { masked: true } : {}), ...(built.cut ? { cut: true } : {}), ...(built.check ? { check: true } : {}), ...(outcome.changed ? { code: "copy_changed" } : {}) };
    },

    async unpublish(origin: CopyOrigin, input: { threadId: string; call?: PublishInput["call"] }): Promise<PageOutcome> {
      const { page, left } = publisher.copyAt(sourceOf(origin)), record = page ?? left;
      if (record?.copyOf?.threadId !== input.threadId) return { status: 404, text: `No page was published from ${origin.id}. Pass the page_id from its link instead.` };
      return publisher.unpublish({ pageId: record.pageId, ...(input.call ? { call: input.call } : {}) });
    },
  };
}
export type ChatCopies = ReturnType<typeof createChatCopies>;
