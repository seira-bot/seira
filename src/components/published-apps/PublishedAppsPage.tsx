import { useCallback, useEffect, useRef, useState } from "react";

import { opensWithLogin, type DraftPage, type PublishedApp, type PublishedAppDeleteRefusal, type PublishedAppsList } from "../../../shared/published-apps";
import type { DocumentSummary } from "../../../shared/document";
import type { SheetSummary } from "../../../shared/sheet";
import type { WhiteboardSummary } from "../../../shared/whiteboard";
import { openExternalLink } from "@/lib/app-links";
import { landOnSearchHit } from "@/lib/focus-message";
import { useShowThreads } from "@/lib/thread-preferences";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { showAppBesideChat } from "@/lib/page-open";
import { openDocument } from "@/lib/document-open";
import { openSheet } from "@/lib/sheet-open";
import { openWhiteboard } from "@/lib/whiteboard-open";
import { rememberPublishedApps } from "@/lib/published-apps";
import { api, ApiError } from "@/state/api";
import { useStore, type AppState } from "@/state/store";
import { SeiraCharacter } from "../seira-character";
import { TOOL_PAGE_TITLE, ToolPage, ToolPageHeader } from "../ToolPageShell";
import { chatForThread, DraftBoardCard, DraftDocumentCard, DraftPageCard } from "./DraftBoardCard";
import { PublishedAppCard, type DeleteProblem } from "./PublishedAppCard";

const DELETE_PROBLEMS: Record<PublishedAppDeleteRefusal, LocaleKey> = {
  gone: "publishedApps.delete.failed", failed: "publishedApps.delete.failed", forbidden: "publishedApps.delete.forbidden",
  no_token: "publishedApps.delete.noToken", token_refused: "publishedApps.delete.tokenRefused", elsewhere: "publishedApps.delete.elsewhere",
};

/** Where the bot's chat about this app opens: the conversation it was published in when the bot still has it, else
 * the bot's chat, else the room that conversation belongs to. Null when the bot and the room are gone. */
export function chatFor(app: PublishedApp, state: Pick<AppState, "bots" | "groups">): { type: "switchTask"; botId: string; threadId: string } | { type: "select"; id: string } | null {
  const bot = state.bots.find((candidate) => candidate.id === app.bot.id);
  const holds = (owner: { threadId: string; tasks?: ReadonlyArray<{ threadId: string }> }) => owner.threadId === app.threadId || (owner.tasks ?? []).some((task) => task.threadId === app.threadId);
  if (bot && app.threadId && holds(bot)) return { type: "switchTask", botId: bot.id, threadId: app.threadId };
  const room = app.threadId ? state.groups.find(holds) : undefined;
  return room ? { type: "select", id: room.id } : bot ? { type: "select", id: bot.id } : null;
}

type DraftKind = "all" | "whiteboards" | "documents" | "sheets" | "apps";
type Draft = { kind: "whiteboard" | "document" | "sheet" | "app"; at: number } & ({ board: WhiteboardSummary } | { page: DraftPage } | { doc: DocumentSummary } | { sheet: SheetSummary });
const KIND_OF: Record<Exclude<DraftKind, "all">, Draft["kind"]> = { whiteboards: "whiteboard", documents: "document", sheets: "sheet", apps: "app" };

/** Whiteboards, documents, sheets and pages from chats as one list, the latest change first, without what is listed as an
 * Estate: a page, or a document or sheet with a shared copy. */
export function draftList(boards: readonly WhiteboardSummary[], pages: readonly DraftPage[], online: readonly PublishedApp[], docs: readonly DocumentSummary[] = [], sheets: readonly SheetSummary[] = []): Draft[] {
  const links = new Set(online.map((app) => app.url).filter(Boolean));
  const shared = new Set(online.flatMap((app) => app.copyOf?.id ?? []));
  return [
    ...boards.map((board): Draft => ({ kind: "whiteboard", at: board.updatedAt, board })),
    ...docs.filter((doc) => !shared.has(doc.id)).map((doc): Draft => ({ kind: "document", at: doc.updatedAt, doc })),
    ...sheets.filter((sheet) => !shared.has(sheet.id)).map((sheet): Draft => ({ kind: "sheet", at: sheet.updatedAt, sheet })),
    ...pages.filter((page) => !page.publishedUrl || !links.has(page.publishedUrl)).map((page): Draft => ({ kind: page.whiteboard ? "whiteboard" : "app", at: page.at, page })),
  ].sort((a, b) => b.at - a.at);
}

/** Everything the person's bots put online, as cards. */
export function PublishedAppsPage() {
  const { state, dispatch } = useStore();
  const [apps, setApps] = useState<PublishedApp[] | null>(null);
  const [included, setIncluded] = useState<PublishedAppsList["included"]>();
  const [failed, setFailed] = useState(false);
  const [boards, setBoards] = useState<WhiteboardSummary[]>([]);
  const [pages, setPages] = useState<DraftPage[]>([]);
  const [docs, setDocs] = useState<DocumentSummary[]>([]);
  const [sheets, setSheets] = useState<SheetSummary[]>([]);
  const [shown, setShown] = useState<DraftKind>("all");
  const showThreads = useShowThreads();
  const back = useRef<HTMLButtonElement>(null);
  const loading = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    loading.current?.abort();
    const controller = new AbortController();
    loading.current = controller;
    try {
      const list = await api<PublishedAppsList>("/api/published-apps", { signal: controller.signal });
      if (controller.signal.aborted) return;
      rememberPublishedApps(list.apps);
      setApps(list.apps);
      setIncluded(list.included);
      setFailed(false);
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    }
  }, []);
  useEffect(() => { void load(); return () => loading.current?.abort(); }, [load]);
  const loadWritten = useCallback((signal?: AbortSignal) => {
    api<{ documents: DocumentSummary[] }>("/api/documents?recent=1", { signal })
      .then((list) => { if (!signal?.aborted) setDocs(list.documents); }, () => undefined);
    api<{ sheets: SheetSummary[] }>("/api/sheets?recent=1", { signal })
      .then((list) => { if (!signal?.aborted) setSheets(list.sheets ?? []); }, () => undefined);
  }, []);
  // Drafts are extra: when whiteboards can't be read the page still lists what is online.
  useEffect(() => {
    const controller = new AbortController();
    api<{ whiteboards: WhiteboardSummary[] }>("/api/whiteboards?recent=1", { signal: controller.signal })
      .then((list) => { if (!controller.signal.aborted) setBoards(list.whiteboards); }, () => undefined);
    api<{ pages: DraftPage[] }>("/api/draft-pages", { signal: controller.signal })
      .then((list) => { if (!controller.signal.aborted) setPages(list.pages); }, () => undefined);
    loadWritten(controller.signal);
    return () => controller.abort();
  }, [loadWritten]);
  useEffect(() => { back.current?.focus({ preventScroll: true }); }, []);

  const open = (url: string) => void openExternalLink(url).catch(() => undefined);
  const openChat = (app: PublishedApp): boolean => {
    const action = chatFor(app, state);
    if (action) dispatch(action);
    return action !== null;
  };
  const preview = (app: PublishedApp) => {
    if (!openChat(app)) dispatch({ type: "showChat" });
    showAppBesideChat(dispatch, { url: app.url, title: app.title, ...(opensWithLogin(app) ? { loginOnly: true } : {}) });
  };
  const openBoard = (board: WhiteboardSummary) => {
    const chat = chatForThread(board.threadId, state);
    if (!chat) return;
    dispatch(chat.action);
    openWhiteboard(board.threadId, { boardId: board.id });
  };
  const openSheetDraft = (sheet: SheetSummary) => {
    const chat = chatForThread(sheet.threadId, state);
    if (!chat) return;
    dispatch(chat.action);
    openSheet(sheet.threadId, sheet.id);
  };
  const openDoc = (doc: DocumentSummary) => {
    const chat = chatForThread(doc.threadId, state);
    if (!chat) return;
    dispatch(chat.action);
    openDocument(doc.threadId, doc.id);
  };
  /** The chat an Estate came from; a shared copy's document or sheet opens beside it. */
  const openSource = (app: PublishedApp) => {
    if (openChat(app) && app.copyOf && app.threadId) (app.copyOf.kind === "sheet" ? openSheet : openDocument)(app.threadId, app.copyOf.id);
  };
  const showPage = (page: DraftPage) => {
    const hit = { ...page, role: "bot", kind: "app", snippet: "", matchStart: 0, matchLength: 0, onActivePath: true };
    void landOnSearchHit(hit, state, dispatch, showThreads).catch(() => dispatch({ type: "error", message: t("chat.conversationGone") }));
  };
  const written = () => { void load(); loadWritten(); };
  const drafts = draftList(boards, pages, apps ?? [], docs, sheets);
  const kinds = (["whiteboards", "documents", "sheets", "apps"] as const).map((kind) => [kind, drafts.filter((draft) => draft.kind === KIND_OF[kind]).length] as const).filter(([, count]) => count > 0);
  // The kinds can be picked only while two or more are listed; otherwise every draft shows.
  const mixed = kinds.length > 1;
  const filter: DraftKind = mixed && kinds.some(([kind]) => kind === shown) ? shown : "all";
  const listed = drafts.filter((draft) => filter === "all" || draft.kind === KIND_OF[filter]);
  const remove = async (app: PublishedApp): Promise<DeleteProblem | null> => {
    try {
      await api("/api/published-apps/delete", { method: "POST", body: JSON.stringify({ id: app.id }) });
    } catch (error) {
      const body = error instanceof ApiError ? error.body : undefined;
      const code = typeof body?.code === "string" && Object.hasOwn(DELETE_PROBLEMS, body.code) ? body.code as PublishedAppDeleteRefusal : "failed";
      if (code !== "gone") return { text: t(DELETE_PROBLEMS[code]), ...(typeof body?.manageUrl === "string" && body.manageUrl === app.manageUrl ? { manageUrl: app.manageUrl } : {}) };
    }
    setApps((current) => current?.filter((one) => one.id !== app.id) ?? current);
    void load();
    return null;
  };

  return (
    <ToolPage label={t("publishedApps.title")}>
      <ToolPageHeader backLabel={t("automations.back")} onBack={() => dispatch({ type: "showChat" })} backRef={back}>
        <h1 className={TOOL_PAGE_TITLE}>{t("publishedApps.title")}</h1>
      </ToolPageHeader>
      <div className="min-h-0 flex-1 overflow-y-auto" data-published-apps={apps ? apps.length : "loading"}>
        <div className="mx-auto w-full max-w-5xl p-4 sm:p-6">
          {apps && apps.length > 0 && <p className="mb-3 text-[14px] leading-relaxed text-ink-secondary">{t("publishedApps.subtitle")}</p>}
          {apps && included && <p data-included-apps={`${included.used}/${included.max}`} className="mb-3 text-[13px] text-ink-secondary">{t("publishedApps.included.used", included)}</p>}
          {failed && !apps ? (
            <section role="alert" className="px-6 py-16 text-center">
              <p className="text-[14px] text-ink-secondary">{t("publishedApps.loadFailed")}</p>
              <button type="button" className="ui-button mt-4" onClick={() => void load()}>{t("common.tryAgain")}</button>
            </section>
          ) : apps && apps.length === 0 && drafts.length === 0 ? (
            <section aria-label={t("publishedApps.empty.title")} className="px-6 py-16 text-center">
              <SeiraCharacter state="sleep" size={96} className="mx-auto mb-2" />
              <h2 className="text-[17px] font-semibold text-ink">{t("publishedApps.empty.title")}</h2>
              <p className="mx-auto mt-2 max-w-sm text-[14px] leading-relaxed text-ink-secondary">{t("publishedApps.empty.body")}</p>
            </section>
          ) : apps && apps.length > 0 ? (
            <ul aria-label={t("publishedApps.title")} className="grid grid-cols-[repeat(auto-fill,minmax(min(340px,100%),1fr))] gap-4">
              {apps.map((app) => (
                <PublishedAppCard key={app.id} app={app} onOpen={open} onPreview={() => preview(app)}
                  onAsk={app.bot.name && chatFor(app, state) ? () => openSource(app) : undefined} onDelete={() => remove(app)} />
              ))}
            </ul>
          ) : null}
          {apps && drafts.length > 0 && (
            <section aria-labelledby="estates-drafts" data-estates-drafts={drafts.length} className={apps.length > 0 ? "mt-8" : ""}>
              <h2 id="estates-drafts" className="text-[15px] font-semibold text-ink">{t("publishedApps.drafts.title")}</h2>
              <p className="mt-1 mb-3 text-[13px] leading-relaxed text-ink-secondary">{t("publishedApps.drafts.body")}</p>
              {mixed && (
                <div role="group" aria-label={t("publishedApps.drafts.filterLabel")} className="mb-3 flex flex-wrap gap-1.5">
                  {([["all", drafts.length] as const, ...kinds]).map(([kind, count]) => [kind, `publishedApps.drafts.filter.${kind}` as const, count] as const).map(([kind, label, count]) => (
                    <button key={kind} type="button" data-draft-filter={kind} aria-pressed={filter === kind} onClick={() => setShown(kind)}
                      className={`rounded-full px-3 py-1 text-[13px] transition-colors ${filter === kind ? "bg-ink text-panel" : "bg-raised/70 text-ink-secondary hover:text-ink"}`}>
                      {t(label, { count })}
                    </button>
                  ))}
                </div>
              )}
              <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(280px,100%),1fr))] gap-4">
                {listed.map((draft) => {
                  if ("sheet" in draft) {
                    const { sheet } = draft;
                    const chat = chatForThread(sheet.threadId, state);
                    return <DraftDocumentCard key={sheet.id} doc={sheet} kind="sheet" place={chat?.name} onOpen={chat ? () => openSheetDraft(sheet) : undefined} onShared={written} />;
                  }
                  if ("doc" in draft) {
                    const { doc } = draft;
                    const chat = chatForThread(doc.threadId, state);
                    return <DraftDocumentCard key={doc.id} doc={doc} place={chat?.name} onOpen={chat ? () => openDoc(doc) : undefined} onShared={written} />;
                  }
                  if ("page" in draft) {
                    const { page } = draft;
                    const here = page.botId ? state.bots.some((bot) => bot.id === page.botId) : state.groups.some((room) => room.id === page.groupId);
                    return <DraftPageCard key={`app:${page.threadId}:${page.messageId}`} page={page} onShow={here ? () => showPage(page) : undefined} />;
                  }
                  const { board } = draft;
                  const chat = chatForThread(board.threadId, state);
                  return <DraftBoardCard key={board.id} board={board} place={chat?.name} onOpen={chat ? () => openBoard(board) : undefined} />;
                })}
              </ul>
            </section>
          )}
        </div>
      </div>
    </ToolPage>
  );
}
