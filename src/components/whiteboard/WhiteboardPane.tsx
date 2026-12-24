import { useEffect, useMemo, useState } from "react";
import { Bot, List, X } from "lucide-react";

import { WHITEBOARD_LIMITS } from "../../../shared/whiteboard";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { closePage, describePage, onPageOpened, openPage, openPageFor } from "@/lib/open-page";
import { BotAvatar } from "@/components/Avatar";
import { dismissWhiteboardNote, retryWhiteboard, showWhiteboardPage, useWhiteboard } from "@/state/whiteboards";
import { useStore } from "@/state/store";
import { PageBar } from "../page/PageBar";
import { PageChangeBar } from "../page/PageChangeBar";
import { usePageChanges } from "../page/use-page-changes";
import { WhiteboardCanvas } from "./WhiteboardCanvas";
import { WhiteboardEmpty } from "./WhiteboardEmpty";
import { useWhiteboardStart, WhiteboardStart } from "./WhiteboardStart";
import { WhiteboardExportMenu } from "./WhiteboardExportMenu";
import { WhiteboardOutline } from "./WhiteboardOutline";
import { toolForKey, toolUsable } from "./WhiteboardToolbar";
import { useWhiteboardEditor } from "./use-whiteboard-undo";
import { useHandFont } from "./whiteboard-hand-font";
import type { ToolId } from "./whiteboard-model";

const PICK_LIMIT = 20;

export function WhiteboardPane({ threadId, boardId, page, canWrite, onClose }: {
  threadId: string;
  boardId: string;
  page?: string;
  canWrite: boolean;
  onClose: () => void;
}) {
  const { state } = useStore();
  const view = useWhiteboard(boardId, page);
  const editor = useWhiteboardEditor(boardId);
  const [tool, setTool] = useState<ToolId>("select");
  const [picked, setPicked] = useState<string[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  const [outline, setOutline] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const [exportFailed, setExportFailed] = useState(false);
  const readOnly = !canWrite || view.readOnly;
  const selected = useMemo(() => picked.filter((id) => view.elements.has(id)), [picked, view.elements]);
  const selectedKey = selected.slice(-PICK_LIMIT).join("|");
  const ready = view.status === "ready";
  const [starting, closeStart] = useWhiteboardStart(ready && !readOnly ? `${boardId}:${view.page}` : null, view.elements.size === 0);
  useHandFont(view.elements);

  useEffect(() => {
    if (!ready) return;
    openPage(threadId, { whiteboard: { boardId, page: view.page, seq: view.seq, ...(selectedKey === "" ? {} : { selected: selectedKey.split("|") }) } });
  }, [ready, threadId, boardId, view.page, view.seq, selectedKey]);
  const shownTitle = ready ? view.summary?.title : undefined;
  const selection = selected.length ? t(selected.length === 1 ? "page.chip.item" : "page.chip.items", { count: selected.length }) : undefined;
  useEffect(() => {
    if (shownTitle !== undefined) describePage(threadId, { kind: "whiteboard", title: shownTitle, ...(selection ? { selection } : {}) });
  }, [threadId, shownTitle, selection]);
  useEffect(() => () => closePage(threadId, boardId), [threadId, boardId]);
  useEffect(() => onPageOpened(() => {
    if (openPageFor(threadId)?.whiteboard?.boardId !== boardId) onClose();
  }), [threadId, boardId, onClose]);

  const changes = usePageChanges(threadId, "whiteboard", boardId, ready ? view.seq : undefined);
  const bots = state.bots ?? [];
  const partner = bots.find((bot) => bot.threadId === threadId || bot.tasks?.some((task) => task.threadId === threadId));
  const botName = (botId: string) => bots.find((bot) => bot.id === botId)?.name ?? t("whiteboard.someBot");
  const avatar = (botId: string, size: number) => {
    const bot = bots.find((one) => one.id === botId);
    return bot ? <BotAvatar bot={bot} size={size} /> : <Bot size={size - 4} aria-hidden />;
  };

  const choose = (next: ToolId) => {
    if (!toolUsable(next, readOnly)) return;
    setTool(next);
    setEditing(null);
  };
  const title = view.summary?.title ?? t("whiteboard.title");
  const pages = view.summary?.pages ?? [];
  const noted = view.note !== null;

  return (
    <div role="region" aria-label={title} data-page-pane={boardId} data-whiteboard-pane
      className="absolute inset-0 flex flex-col bg-panel"
      onKeyDown={(event) => {
        if (event.defaultPrevented || (event.target instanceof HTMLElement && event.target.matches("input, textarea, select, [contenteditable=true]"))) return;
        if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === "z") {
          event.preventDefault();
          if (!readOnly) editor.undo();
          return;
        }
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        const next = toolForKey(event.key);
        if (next) {
          event.preventDefault();
          choose(next);
        }
      }}>
      <PageBar threadId={threadId} kind="whiteboard" id={boardId} title={title} maxTitle={WHITEBOARD_LIMITS.title} onClose={onClose}
        {...(ready && !readOnly ? { onRename: editor.rename, history: editor } : {})}>
        {pages.length > 1 && (
          <div role="group" aria-label={t("whiteboard.pages")} className="flex max-w-[40%] items-center gap-1 overflow-x-auto">
            {pages.map((one) => (
              <button key={one.id} type="button" aria-pressed={view.page === one.id} onClick={() => { setPicked([]); setEditing(null); showWhiteboardPage(boardId, one.id); }}
                className="ui-chip shrink-0 whitespace-nowrap hover:bg-ink/[0.06] aria-pressed:bg-raised aria-pressed:text-ink">{one.name}</button>
            ))}
          </div>
        )}
        {ready && <WhiteboardExportMenu boardId={boardId} page={view.page} title={title} elements={view.elements} selected={selected} {...(view.summary?.brand ? { brand: view.summary.brand } : {})} onFailed={() => setExportFailed(true)} />}
        <button type="button" aria-pressed={outline} onClick={() => setOutline((on) => !on)} aria-label={t("whiteboard.outline")} title={t("whiteboard.outline")} className="ui-icon-button aria-pressed:bg-raised">
          <List size={16} aria-hidden />
        </button>
      </PageBar>
      <div role="status" aria-live="polite" className="sr-only">{announcement}</div>
      {view.status === "loading" && <div className="flex flex-1 items-center justify-center text-[13px] text-ink-secondary">{t("whiteboard.loading")}</div>}
      {view.status === "failed" && (
        <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center text-[13px] text-ink-secondary">
          <p>{t("whiteboard.failed")}</p>
          <button type="button" onClick={() => retryWhiteboard(boardId)} className="ui-button ui-button-sm">{t("whiteboard.retry")}</button>
        </div>
      )}
      {view.status === "gone" && <div role="status" className="flex flex-1 items-center justify-center px-6 text-center text-[13px] text-ink-secondary">{t("whiteboard.gone")}</div>}
      {ready && outline && (
        <WhiteboardOutline elements={view.elements} selected={selected} onPick={(id) => { setPicked([id]); setOutline(false); }} />
      )}
      {ready && !outline && (
        <div className="@container/board relative flex min-h-0 flex-1 flex-col">
          {starting ? (
            <WhiteboardStart threadId={threadId} cameraKey={`${boardId}:${view.page}`} title={title} bot={partner?.name ?? t("whiteboard.someBot")} editor={editor} onClose={closeStart} />
          ) : (
            <WhiteboardCanvas
              boardId={boardId} page={view.page} seq={view.seq} since={changes.since} status={view.status} elements={view.elements} {...(view.summary?.brand ? { brand: view.summary.brand } : {})}
              claims={view.claims} marks={view.marks} tool={tool} readOnly={readOnly} selected={selected} onSelect={setPicked}
              editing={editing} onEdit={setEditing} onTool={choose} editor={editor} avatar={avatar} botName={botName} {...(partner ? { askName: partner.name } : {})} announce={setAnnouncement} />
          )}
          {readOnly && view.elements.size === 0 && <WhiteboardEmpty />}
          {/* At the top, since the tools and their options lie at the foot, and below a note or, where it is narrow, the zoom buttons. */}
          <PageChangeBar changes={changes} canUndo={!readOnly} className={cn("bottom-auto top-16", !noted && !exportFailed && "@min-[40rem]/board:top-3")} />
          {exportFailed && !noted && (
            <div role="status" data-wb-note className="absolute left-3 top-3 z-[1] flex max-w-[60%] items-center gap-2 rounded-xl border border-hairline/60 bg-panel py-1.5 pe-1.5 ps-3 text-[13px] leading-[18px] text-ink">
              <span>{t("whiteboard.export.failed")}</span>
              <button type="button" aria-label={t("whiteboard.dismiss")} onClick={() => setExportFailed(false)} className="ui-icon-button"><X size={16} aria-hidden /></button>
            </div>
          )}
          {noted && (
            <div role="status" data-wb-note className={cn("absolute left-3 top-3 z-[1] flex max-w-[60%] items-center gap-2 rounded-xl border border-hairline/60 bg-panel py-1.5 pe-1.5 ps-3 text-[13px] leading-[18px] text-ink")}>
              <span>{t(`whiteboard.note.${view.note!}`)}</span>
              <button type="button" aria-label={t("whiteboard.dismiss")} onClick={() => dismissWhiteboardNote(boardId)} className="ui-icon-button"><X size={16} aria-hidden /></button>
            </div>
          )}
        </div>
      )}
      {ready && outline && <PageChangeBar changes={changes} canUndo={!readOnly} />}
    </div>
  );
}
