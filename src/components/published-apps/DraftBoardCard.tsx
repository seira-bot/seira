import { useState, useSyncExternalStore } from "react";
import { AppWindow, FileText, MessageSquare, PanelRight, Presentation, Sheet } from "lucide-react";

import type { DocumentSummary } from "../../../shared/document";
import type { DraftPage } from "../../../shared/published-apps";
import type { WhiteboardSummary } from "../../../shared/whiteboard";
import { t } from "@/lib/i18n";
import { relativeTime } from "@/lib/memory";
import { SKIN_MODE, readSkin, subscribeSkin } from "@/lib/skins";
import type { AppState } from "@/state/store";
import { ShareCopy } from "../page/ShareCopy";
import { useSeenInView } from "../whiteboard/WhiteboardCard";

export type ThreadChat = { type: "switchTask"; botId: string; threadId: string } | { type: "select"; id: string; thread?: string };

/** Where a conversation opens, and the name it goes by: a bot's chat or one of its tasks, or a room or one of its
 * threads. Null when neither the bot nor the room is still here. */
export function chatForThread(threadId: string, state: Pick<AppState, "bots" | "groups">): { action: ThreadChat; name: string } | null {
  for (const bot of state.bots) {
    if (bot.threadId === threadId) return { action: { type: "select", id: bot.id }, name: bot.name };
    if ((bot.tasks ?? []).some((task) => task.threadId === threadId)) return { action: { type: "switchTask", botId: bot.id, threadId }, name: bot.name };
  }
  for (const room of state.groups) {
    if (room.threadId === threadId) return { action: { type: "select", id: room.id }, name: room.name };
    if ((room.tasks ?? []).some((task) => task.threadId === threadId)) return { action: { type: "select", id: room.id, thread: threadId }, name: room.name };
  }
  return null;
}

/** A whiteboard that lives in a chat and is not online: a picture of it, where it is, and Open beside that chat. */
export function DraftBoardCard({ board, place, onOpen }: { board: WhiteboardSummary; place?: string; onOpen?: () => void }) {
  const [ref, seen] = useSeenInView<HTMLLIElement>();
  const mode = useSyncExternalStore(subscribeSkin, () => SKIN_MODE[readSkin()], () => "dark" as const);
  const [broken, setBroken] = useState(false);
  const picture = `/api/whiteboards/${encodeURIComponent(board.id)}/thumbnail?theme=${mode}&seq=${board.seq}`;
  const pill = "inline-block rounded-full bg-inset px-2 py-0.5 text-[12px] text-ink-secondary";
  const facts = [place, relativeTime(board.updatedAt)].filter(Boolean).join(" · ");
  return (
    <li ref={ref} data-draft-board={board.id} className="flex flex-col overflow-hidden rounded-2xl border border-hairline/40 bg-card">
      <div className="flex aspect-[16/10] w-full items-center justify-center border-b border-hairline/30 bg-raised">
        {seen && !broken
          ? <img src={picture} alt="" draggable={false} loading="lazy" onError={() => setBroken(true)} className="h-full w-full object-contain" />
          : <Presentation size={28} aria-hidden className="text-ink-tertiary" />}
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-2 p-3.5">
        <div className="min-w-0">
          <h3 dir="auto" className="truncate text-[15px] font-semibold text-ink" title={board.title}>{board.title}</h3>
          <p dir="auto" className="mt-0.5 truncate text-[13px] text-ink-secondary">{facts}</p>
          <p className="mt-1.5 flex flex-wrap gap-1.5">
            <span className={pill}>{t("publishedApps.drafts.whiteboard")}</span>
            <span data-draft-badge className={pill}>{t("publishedApps.drafts.badge")}</span>
          </p>
        </div>
        {onOpen && (
          <div className="mt-auto flex items-center gap-2">
            <button type="button" className="ui-button ui-button-md" onClick={onOpen} aria-label={t("publishedApps.drafts.openOf", { name: board.title })}>
              <PanelRight size={14} aria-hidden="true" />{t("whiteboard.card.open")}
            </button>
          </div>
        )}
      </div>
    </li>
  );
}

/** A document or a sheet of a chat: its title, where it is, Open beside that chat, and Share. */
export function DraftDocumentCard({ doc, place, onOpen, onShared, kind = "document" }: { doc: Pick<DocumentSummary, "id" | "title" | "seq" | "updatedAt">; place?: string; onOpen?: () => void; onShared?: () => void; kind?: "document" | "sheet" }) {
  const Icon = kind === "sheet" ? Sheet : FileText;
  const pill = "inline-block rounded-full bg-inset px-2 py-0.5 text-[12px] text-ink-secondary";
  const facts = [place, relativeTime(doc.updatedAt)].filter(Boolean).join(" · ");
  return (
    <li {...(kind === "sheet" ? { "data-draft-sheet": doc.id } : { "data-draft-document": doc.id })} className="flex flex-col overflow-hidden rounded-2xl border border-hairline/40 bg-card">
      <div className="flex aspect-[16/10] w-full items-center justify-center border-b border-hairline/30 bg-raised">
        <Icon size={28} aria-hidden className="text-ink-tertiary" />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-2 p-3.5">
        <div className="min-w-0">
          <h3 dir="auto" className="truncate text-[15px] font-semibold text-ink" title={doc.title}>{doc.title}</h3>
          <p dir="auto" className="mt-0.5 truncate text-[13px] text-ink-secondary">{facts}</p>
          <p className="mt-1.5 flex flex-wrap gap-1.5">
            <span className={pill}>{t(kind === "sheet" ? "publishedApps.drafts.sheet" : "publishedApps.drafts.document")}</span>
            <span data-draft-badge className={pill}>{t("publishedApps.drafts.badge")}</span>
          </p>
        </div>
        {onOpen && (
          <div className="mt-auto flex items-center gap-2">
            <button type="button" className="ui-button ui-button-md" onClick={onOpen} aria-label={t("publishedApps.drafts.openOf", { name: doc.title })}>
              <PanelRight size={14} aria-hidden="true" />{t("whiteboard.card.open")}
            </button>
            <ShareCopy card origin={{ kind, id: doc.id }} title={doc.title} seq={doc.seq} onChange={onShared} />
          </div>
        )}
      </div>
    </li>
  );
}

/** A page a bot showed in a chat with show_html (slides, a mockup, a design, a whiteboard made as a page): no picture of it is drawn here, since that
 * would run the bot's page outside its chat; Show in chat scrolls to the reply that holds it. */
export function DraftPageCard({ page, onShow }: { page: DraftPage; onShow?: () => void }) {
  const pill = "inline-block rounded-full bg-inset px-2 py-0.5 text-[12px] text-ink-secondary";
  const Icon = page.whiteboard ? Presentation : AppWindow;
  const facts = [page.name, relativeTime(page.at)].filter(Boolean).join(" · ");
  return (
    <li data-draft-page={page.messageId} className="flex flex-col overflow-hidden rounded-2xl border border-hairline/40 bg-card">
      <div className="flex aspect-[16/10] w-full items-center justify-center border-b border-hairline/30 bg-raised">
        <Icon size={28} aria-hidden className="text-ink-tertiary" />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-2 p-3.5">
        <div className="min-w-0">
          <h3 dir="auto" className="truncate text-[15px] font-semibold text-ink" title={page.title}>{page.title}</h3>
          <p dir="auto" className="mt-0.5 truncate text-[13px] text-ink-secondary">{facts}</p>
          <p className="mt-1.5 flex flex-wrap gap-1.5">
            <span className={pill}>{t(page.whiteboard ? "publishedApps.drafts.whiteboard" : "publishedApps.drafts.app")}</span>
            <span data-draft-badge className={pill}>{t("publishedApps.drafts.badge")}</span>
          </p>
        </div>
        {onShow && (
          <div className="mt-auto flex items-center gap-2">
            <button type="button" className="ui-button ui-button-md" onClick={onShow} aria-label={t("publishedApps.drafts.showOf", { name: page.title })}>
              <MessageSquare size={14} aria-hidden="true" />{t("publishedApps.drafts.show")}
            </button>
          </div>
        )}
      </div>
    </li>
  );
}
