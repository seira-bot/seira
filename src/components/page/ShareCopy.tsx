import { ArrowUpRight, Check, Copy, Globe, Loader2, Share2, X } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";

import type { PublishedPageCard } from "../../../shared/published-page";
import type { CopyAudience, CopyOrigin, ShareState } from "../../../shared/shared-copy";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { openExternalLink } from "@/lib/app-links";
import { useCopyFeedback } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import { relativeTime } from "@/lib/memory";
import { ACCESS_LABEL } from "@/lib/published-apps";
import { ui } from "@/lib/ui-anchor";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { api, ApiError } from "@/state/api";
import { useStore } from "@/state/store";
import { unpublishPage } from "../app/app-api";
import { PublishRefusal } from "../app/PublishRefusal";
import { Select } from "../Select";
import { GuestEditingSection } from "./GuestEditing";

interface ShareCopyProps {
  origin: CopyOrigin;
  title: string;
  /** The change of the original that the person sees. */
  seq: number;
  /** A filter hides rows of the sheet from this person, and the copy has them. */
  filtered?: boolean;
  /** The person is done here, and the copy may have gone online, changed or been taken down. */
  onChange?: () => void;
}

/** Share on a document or a sheet: a read-only copy of it at a link. Shown only to someone who can publish from here. */
export function ShareCopy({ card = false, ...props }: ShareCopyProps & { /** On a card, not on the page's bar. */ card?: boolean }) {
  const { state } = useStore();
  const admin = useOwnerOrAdmin();
  const [open, setOpen] = useState(false);
  if (admin !== true || state.config?.pages?.offered === false) return null;
  return (
    <>
      <button type="button" aria-haspopup="dialog" aria-label={card ? t("page.share.title", { title: props.title }) : t("page.share")} title={t("page.share")} data-ui={card ? undefined : ui("page.share")}
        onClick={() => setOpen(true)} className={`ui-button ${card ? "ui-button-md" : "ui-button-sm"}`}>
        <Share2 size={card ? 14 : 16} aria-hidden /><span className={card ? undefined : "hidden @min-[34rem]/pagebar:inline"}>{t("page.share")}</span>
      </button>
      {open && <ShareCopyDialog {...props} onClose={() => setOpen(false)} />}
    </>
  );
}

interface Refusal { text: string; signIn?: boolean; upgrade?: boolean }

/** Null when the copy's own line says it: an upload without an answer. */
function refusalOf(error: unknown): Refusal | null {
  if (!(error instanceof ApiError)) return { text: t("page.share.failed") };
  const { code, reason, card } = (error.body ?? {}) as { code?: unknown; reason?: unknown; card?: PublishedPageCard };
  if (card?.uncertain) return null;
  if (code === "copy_changed") return { text: t("page.share.changed") };
  if (code === "copy_too_big") return { text: t("page.share.tooBig") };
  return { text: card?.message ?? error.message, signIn: reason === "sign_in", upgrade: card?.upgrade === true };
}

function ShareCopyDialog({ origin, title, seq, filtered, onChange, onClose }: ShareCopyProps & { onClose: () => void }) {
  const path = `/api/${origin.kind}s/${encodeURIComponent(origin.id)}/share`;
  const titleId = useId(), whoId = useId();
  const dialog = useRef<HTMLDivElement>(null);
  const [share, setShare] = useState<ShareState | null>(null);
  const [failed, setFailed] = useState(false);
  const [access, setAccess] = useState<CopyAudience | null>(null);
  const [busy, setBusy] = useState<"share" | "unpublish" | null>(null);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const { state: copied, copy: copyLink } = useCopyFeedback(share?.copy?.url ?? "");
  const tried = useRef(false);
  const close = () => {
    onClose();
    if (tried.current) onChange?.();
  };
  useModalDialog(dialog, close);

  const load = useCallback(async () => {
    try {
      setShare(await api<ShareState>(path));
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [path]);
  useEffect(() => { void load(); }, [load]);

  const copy = share?.copy, choices = share?.choices ?? [];
  const begin = (what: "share" | "unpublish") => {
    tried.current = true;
    // The button pressed is disabled next, and Escape and Tab work only from inside the dialog.
    dialog.current?.focus();
    setBusy(what);
    setRefusal(null);
  };
  const end = () => {
    setBusy(null);
    // Closed before the answer came.
    if (!dialog.current) onChange?.();
  };
  const publish = async () => {
    begin("share");
    try {
      setShare(await api<ShareState>(path, { method: "POST", body: JSON.stringify({ seq, ...(copy ? { pageId: copy.pageId } : choices.length > 1 ? { access: access ?? choices[0] } : {}) }) }));
    } catch (error) {
      setRefusal(refusalOf(error));
      await load();
    }
    end();
  };
  const unpublish = async (pageId: string) => {
    begin("unpublish");
    if (!await unpublishPage(pageId)) setRefusal({ text: t("chat.page.unpublishFailed") });
    await load();
    end();
  };
  const open = (url: string) => void openExternalLink(url).catch(() => undefined);

  const accessLabel = copy && ACCESS_LABEL[copy.access], stale = copy ? copy.seq < seq : false;
  const spinner = <Loader2 size={14} aria-hidden className="animate-spin motion-reduce:animate-none" />;
  return createPortal(
    <div className="ui-scrim fixed inset-0 z-[60] flex items-center justify-center p-4" onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}>
      <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby={titleId} aria-busy={busy !== null || undefined} tabIndex={-1} data-share-copy={copy ? (stale ? "changed" : "current") : "none"}
        className="ui-modal flex max-h-full w-full max-w-[460px] flex-col text-ink shadow-2xl outline-none! animate-pop-in motion-reduce:animate-none">
        <header className="flex items-center gap-2 ps-5 pe-3 pt-3">
          <h2 id={titleId} dir="auto" className="min-w-0 flex-1 truncate text-[17px] font-semibold">{t("page.share.title", { title })}</h2>
          <button type="button" aria-label={t("common.close")} title={t("common.close")} onClick={close} className="ui-icon-button"><X size={16} aria-hidden /></button>
        </header>
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 pb-5 pt-1 text-[13px] leading-relaxed">
          <p className="text-ink-secondary">{t(origin.kind === "sheet" ? "page.share.sheet" : "page.share.document")}</p>
          {filtered && <p className="text-ink">{t("page.share.filtered")}</p>}
          {!share && !failed && <p role="status" className="flex items-center gap-2 text-ink-secondary">{spinner}{t("page.share.loading")}</p>}
          {failed && (
            <div role="alert" className="flex items-center gap-2 text-ink-secondary">
              <span className="min-w-0 flex-1">{t("page.share.failed")}</span>
              <button type="button" onClick={() => void load()} className="ui-button ui-button-md">{t("common.tryAgain")}</button>
            </div>
          )}
          {copy && !failed && (
            <div className="flex flex-col gap-1">
              <div className="flex min-w-0 items-center gap-2 rounded-xl bg-inset py-1.5 ps-3 pe-1.5">
                <Globe size={14} aria-hidden className="shrink-0 text-ink-tertiary" />
                <a href={copy.url} dir="ltr" onClick={(event) => { event.preventDefault(); open(copy.url); }} className="min-w-0 flex-1 truncate text-accent-text hover:underline">{copy.url}</a>
                <button type="button" onClick={copyLink} className="ui-button ui-button-md">
                  {copied === "copied" ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}{t(copied === "copied" ? "chat.page.copied" : "chat.page.copyLink")}
                </button>
              </div>
              <p className="text-ink-secondary">{[accessLabel && t(accessLabel), t("page.share.shared", { time: relativeTime(copy.sharedAt) })].filter(Boolean).join(" · ")}</p>
              <p role="status" className={stale || copy.uncertain ? "text-ink" : "text-ink-secondary"}>{t(copy.uncertain ? "chat.page.uncertain" : stale ? "page.share.stale" : "page.share.current")}</p>
            </div>
          )}
          {(share?.masked || share?.check) && (
            <p role="status" className="text-ink">{share.masked && `${t(share.cut ? "page.share.cut" : "page.share.masked")} `}{t("page.share.check")}</p>
          )}
          {share && !copy && !failed && choices[0] && (
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
              <span id={whoId}>{t("page.share.who")}</span>
              {choices.length > 1
                ? <Select size="sm" aria-labelledby={whoId} value={access ?? choices[0]} disabled={busy !== null} onChange={(event) => setAccess(event.target.value as CopyAudience)}>
                    {choices.map((choice) => <option key={choice} value={choice}>{t(ACCESS_LABEL[choice]!)}</option>)}
                  </Select>
                : <span className="text-ink-secondary">{t(ACCESS_LABEL[choices[0]]!)}</span>}
            </div>
          )}
          {share?.elsewhere && <p className="text-ink-secondary [overflow-wrap:anywhere]">{t("page.share.elsewhere", { url: share.elsewhere })}</p>}
          {refusal && <PublishRefusal {...refusal} onLeave={close} />}
          {share && !failed && (
            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
              {copy && <>
                <button type="button" disabled={busy !== null} onClick={() => void unpublish(copy.pageId)} className="ui-button me-auto">{busy === "unpublish" && spinner}{t("chat.page.unpublish")}</button>
                {copy.shareUrl && <button type="button" onClick={() => open(copy.shareUrl!)} title={t("publishedApps.card.shareHint")} className="ui-button">{t("page.share.choose")}</button>}
                <button type="button" onClick={() => open(copy.url)} className="ui-button"><ArrowUpRight size={14} aria-hidden />{t("chat.page.open")}</button>
              </>}
              <button type="button" disabled={busy !== null} onClick={() => void publish()} className={`ui-button ${!copy || stale || copy.uncertain ? "ui-button-primary" : ""}`}>
                {busy === "share" && spinner}{t(copy ? "chat.preview.republish" : "page.share.create")}
              </button>
            </div>
          )}
          {origin.kind === "document" && <GuestEditingSection documentId={origin.id} seq={seq} />}
        </div>
      </div>
    </div>,
    document.body,
  );
}
