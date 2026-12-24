import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";

import { useCaptionChrome } from "../DesktopCapabilities";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { onPageAsked } from "@/lib/page-asked";
import { clampChatWidth, loadChatWidth, PAGE_CHAT_MIN, PageLayoutContext, pageFitsBeside, saveChatWidth, type PageLayout } from "@/lib/page-layout";
import { useOptionalStoreRef } from "@/state/store-ref";
import { PagePaneContext } from "../app/PageTools";
import { DocumentPaneHost } from "../document/DocumentPaneHost";
import { SheetPaneHost } from "../sheet/SheetPaneHost";
import { WhiteboardPaneHost } from "../whiteboard/WhiteboardPaneHost";

const ChatNoticesContext = createContext<ReactNode>(null);

/** Where the chat shows its errors and notices, unless a page covers it: then PageSplit shows them above the page. */
export function ChatNotices() {
  return useContext(ChatNoticesContext);
}

/** The chat, and beside it the page the person has open. Where both don't fit, one of them shows at a time under two
 * tabs, and the message box stays under the page. `apps`: pages that bots show in the chat open here too.
 * `messageBox` is the height of the message box, which a page over the chat leaves free. `notices` stay in sight. */
export function PageSplit({ threadId, canWrite, apps = false, messageBox, notices, children }: {
  threadId: string | undefined;
  canWrite: boolean;
  apps?: boolean;
  messageBox: number;
  notices?: ReactNode;
  children: ReactNode;
}) {
  const row = useRef<HTMLDivElement>(null);
  const [pane, setPane] = useState<HTMLDivElement | null>(null);
  const [page, setPage] = useState<string | null>(null);
  const [width, setWidth] = useState(0);
  const [wanted, setWanted] = useState(loadChatWidth);
  const [full, setFull] = useState(false);
  const [showChat, setShowChat] = useState(false);
  const { dragProps } = useCaptionChrome();

  // The slot is filled from several places (portals), so what it holds says whether a page is open.
  useLayoutEffect(() => {
    if (!pane) return;
    const read = () => setPage(pane.querySelector("[data-page-pane]")?.getAttribute("data-page-pane") ?? (pane.childElementCount ? "" : null));
    read();
    const watch = new MutationObserver(read);
    watch.observe(pane, { childList: true });
    return () => watch.disconnect();
  }, [pane]);
  // A page that was just opened shows, also when the chat was in front.
  useLayoutEffect(() => { setShowChat(false); if (page === null) setFull(false); }, [page]);
  useLayoutEffect(() => { setFull(false); }, [threadId]);
  useEffect(() => onPageAsked((asked) => { if (asked === threadId) setShowChat(false); }), [threadId]);
  useLayoutEffect(() => {
    const node = row.current;
    if (!node) return;
    const read = () => setWidth(node.clientWidth);
    read();
    const watch = new ResizeObserver(read);
    watch.observe(node);
    return () => watch.disconnect();
  }, []);

  const open = page !== null;
  useRoomForPage(open, row);
  const beside = open && pageFitsBeside(width);
  const over = open && !beside;
  const covered = over ? !showChat : beside && full;
  const lifted = covered && notices;
  const chat = clampChatWidth(wanted, width);
  const resize = (next: number) => { const fit = clampChatWidth(next, width); setWanted(fit); return fit; };
  const layout = useMemo<PageLayout>(() => ({
    beside, full: beside && full, setFull,
    ask() {
      setFull(false);
      requestAnimationFrame(() => row.current?.querySelector<HTMLTextAreaElement>("[data-look=composer] textarea")?.focus());
    },
  }), [beside, full]);

  return (
    <PageLayoutContext value={layout}>
      {over && (
        <div {...dragProps} className="flex justify-center border-b border-hairline/40 px-3 py-2 max-md:pl-14">
          <div role="group" aria-label={t("page.tabs")} className="grid w-full max-w-[320px] grid-cols-2 rounded-full bg-inset p-1">
            {([["chat", showChat], ["page", !showChat]] as const).map(([key, on]) => (
              <button key={key} type="button" aria-pressed={on} onClick={() => setShowChat(key === "chat")}
                className="min-h-7 rounded-full px-3 text-[13px] font-medium text-ink-secondary hover:text-ink aria-pressed:bg-raised aria-pressed:text-ink aria-pressed:shadow-sm">
                {t(`page.tab.${key}`)}
              </button>
            ))}
          </div>
        </div>
      )}
      {lifted && <div className="pt-2 empty:hidden">{notices}</div>}
      <div ref={row} data-page-split={beside ? "beside" : over ? "over" : undefined} data-chat-covered={covered && over ? "" : undefined} className="relative flex min-h-0 flex-1">
        <div className={cn("relative flex min-w-0 flex-1 flex-col", beside && "flex-none", beside && full && "hidden")} style={beside ? { width: chat } : undefined}>
          <ChatNoticesContext value={lifted ? null : notices}><PagePaneContext value={apps ? pane : null}>{children}</PagePaneContext></ChatNoticesContext>
        </div>
        {beside && !full && <SplitHandle value={chat} max={clampChatWidth(Infinity, width)} onResize={resize} left={() => row.current?.getBoundingClientRect().left ?? 0} />}
        <div ref={setPane} data-page-pane-slot
          className={cn(!open ? "contents" : beside ? cn("relative min-w-0 flex-1", !full && "border-l border-hairline/40") : cn("absolute inset-x-0 top-0 z-[1]", showChat && "hidden"))}
          style={over ? { bottom: messageBox } as CSSProperties : undefined} />
      </div>
      <WhiteboardPaneHost threadId={threadId} pane={pane} canWrite={canWrite} />
      <DocumentPaneHost threadId={threadId} pane={pane} canWrite={canWrite} />
      <SheetPaneHost threadId={threadId} pane={pane} canWrite={canWrite} />
    </PageLayoutContext>
  );
}

const SIDE_PANELS = { settingsOpen: "toggleSettings", computerOpen: "toggleComputer", inspectorOpen: "toggleInspector", activityOpen: "toggleActivity" } as const;
type SidePanel = keyof typeof SIDE_PANELS;

/** An opened page takes the place of the side panel when that lets the chat stay beside it. The panel comes back when
 * the page closes, unless the person opened one meanwhile. Leaving the chat closes no page, so the panel stays away. */
function useRoomForPage(open: boolean, row: RefObject<HTMLElement | null>) {
  const store = useOptionalStoreRef();
  const latest = useRef(store);
  latest.current = store;
  const taken = useRef<SidePanel | null>(null);
  useEffect(() => {
    const now = latest.current;
    if (!open) {
      const panel = taken.current;
      taken.current = null;
      if (panel && now && !(Object.keys(SIDE_PANELS) as SidePanel[]).some((key) => now.state()[key])) now.dispatch({ type: SIDE_PANELS[panel], open: true });
      return;
    }
    const node = row.current;
    if (!now || !node || pageFitsBeside(node.clientWidth) || node.closest("aside")) return;
    const panel = (Object.keys(SIDE_PANELS) as SidePanel[]).find((key) => now.state()[key]);
    const beside = panel && window.innerWidth - node.getBoundingClientRect().left;
    if (!panel || !beside || !pageFitsBeside(beside)) return;
    taken.current = panel;
    now.dispatch({ type: SIDE_PANELS[panel], open: false });
  }, [open, row]);
}

/** The edge between the chat and the page: drag it, or use the arrow keys. */
function SplitHandle({ value, max, onResize, left }: { value: number; max: number; onResize(width: number): number; left(): number }) {
  const held = (on: boolean) => {
    document.body.style.cursor = on ? "col-resize" : "";
    document.body.style.userSelect = on ? "none" : "";
  };
  useEffect(() => () => held(false), []);
  return (
    <div role="separator" aria-orientation="vertical" aria-label={t("page.resize")} aria-valuemin={PAGE_CHAT_MIN} aria-valuemax={max} aria-valuenow={value} tabIndex={0}
      className="absolute inset-y-0 z-[3] w-3 -translate-x-1/2 cursor-col-resize touch-none outline-none after:absolute after:inset-y-0 after:left-[5px] after:w-0.5 hover:after:bg-accent/40 focus-visible:after:bg-focus"
      style={{ left: value }}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        held(true);
      }}
      onPointerMove={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) onResize(event.clientX - left()); }}
      onLostPointerCapture={() => { held(false); saveChatWidth(value); }}
      onKeyDown={(event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        saveChatWidth(onResize(value + (event.key === "ArrowRight" ? 16 : -16)));
      }} />
  );
}
