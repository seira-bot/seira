import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import { Download, LoaderCircle, Minus, Plus, RotateCcw } from "lucide-react";
import { requestMessageFile, useLocalFileSave, type MessageAttachmentContext } from "../AttachmentPreview";
import { readPreviewBytes } from "../TableFilePreview";
import { t } from "@/lib/i18n";
import { isOutsideWorkspaceFailure } from "@/lib/server-error";
import { PdfFrame } from "./PdfFrame";
import { PDF_MAX_BYTES } from "./pdf-document";

const ZOOMS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];

/** A PDF in a message, with its page number, zoom, Reload and Save. */
export default function PdfFileContent({ path, name, message, onClose }: { path: string; name: string; message: MessageAttachmentContext; onClose: () => void }) {
  const [attempt, setAttempt] = useState(0);
  const [data, setData] = useState<Uint8Array | null>(null);
  const [error, setError] = useState<"size" | "load" | { reason: string; outsideWorkspace: boolean } | null>(null);
  const [page, setPage] = useState<{ number: number; total: number } | null>(null);
  const [zoom, setZoom] = useState(1);
  const save = useLocalFileSave(path, name, message);

  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    setData(null);
    setPage(null);
    setZoom(1);
    void (async () => {
      let answered = false;
      try {
        const response = await requestMessageFile(path, message, controller.signal);
        answered = true;
        const bytes = await readPreviewBytes(response, controller.signal, PDF_MAX_BYTES);
        if (!controller.signal.aborted) setData(bytes);
      } catch (reason) {
        if (controller.signal.aborted) return;
        // A refusal from the server says why; only a request that got no answer (TypeError) is the connection.
        if (!answered && reason instanceof Error && !(reason instanceof TypeError)) setError({ reason: reason.message, outsideWorkspace: isOutsideWorkspaceFailure((reason as { code?: unknown }).code) });
        else setError(reason instanceof Error && reason.message === "size" ? "size" : "load");
      }
    })();
    return () => controller.abort();
  }, [path, message.threadId, message.messageId, attempt]);

  const step = useCallback((by: 1 | -1) => setZoom((now) => ZOOMS[Math.min(ZOOMS.length - 1, Math.max(0, ZOOMS.indexOf(now) + by))]!), []);
  const zoomKey = useCallback((key: string) => key === "0" ? setZoom(1) : step(key === "-" ? -1 : 1), [step]);

  const showPage = useCallback((next: { number: number; total: number } | null) =>
    setPage((now) => now?.number === next?.number && now?.total === next?.total ? now : next), []);
  const shown = page !== null;
  // A layout effect, so that the first key after the page number shows is not lost.
  useLayoutEffect(() => {
    if (!shown) return;
    const press = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey || !["+", "=", "-", "0"].includes(event.key)) return;
      event.preventDefault();
      zoomKey(event.key);
    };
    document.addEventListener("keydown", press);
    return () => document.removeEventListener("keydown", press);
  }, [shown, zoomKey]);

  const fit = t("pdf.fitWidth", { percent: Math.round(zoom * 100) });
  const saveLabel = t("attach.saveAria", { name });
  const saveFailed = save.state === "failed" && <p role="alert" className="mt-2 text-[12px] text-danger">{save.reason}</p>;
  const recovery = <>
    <div className="mt-3 flex flex-wrap justify-center gap-2">
      <button type="button" className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-lg border border-hairline px-3 py-2 hover:bg-raised" disabled={save.state === "saving"} onClick={() => void save.save()}><Download size={14} className="shrink-0" /><span className="min-w-0 break-all">{saveLabel}</span></button>
      <button type="button" className="rounded-lg border border-hairline px-3 py-2 hover:bg-raised" onClick={() => setAttempt(attempt + 1)}>{t("chat.retry")}</button>
    </div>
    {saveFailed}
  </>;
  if (typeof error === "object" && error?.outsideWorkspace) return <div className="p-8 text-center text-sm"><p role="alert" className="text-ink-secondary">{t("markdown.outsideWorkspace")}</p></div>;
  if (error) return <div className="p-8 text-center text-sm">
    <p role="alert" className="text-ink-secondary">{typeof error === "object" ? t("markdown.refused", { reason: error.reason }) : error === "size" ? t("pdf.tooLarge", { size: PDF_MAX_BYTES / 1024 / 1024 }) : t("pdf.loadFailed")}</p>
    {recovery}
  </div>;
  if (!data) return <div className="p-12 text-center text-sm text-ink-secondary"><span role="status" className="inline-flex items-center gap-2"><LoaderCircle size={16} className="animate-spin" />{t("pdf.loading")}</span>{recovery}</div>;
  const toolbar = <>
    <div className="flex items-center gap-1">
      <span className="min-w-0 truncate text-[12px] tabular-nums text-ink-secondary">{page && t("pdf.page", { page: page.number, total: page.total })}</span>
      <div className="ms-auto flex shrink-0 items-center gap-1">
        {page && <>
          <button type="button" className="table-action" aria-label={t("canvas.zoomOut")} title={t("canvas.zoomOut")} disabled={zoom === ZOOMS[0]} onClick={() => step(-1)}><Minus size={14} /></button>
          <button type="button" className="table-action min-w-12 text-[12px] tabular-nums" aria-label={fit} title={fit} onClick={() => setZoom(1)}>{Math.round(zoom * 100)}%</button>
          <button type="button" className="table-action" aria-label={t("canvas.zoomIn")} title={t("canvas.zoomIn")} disabled={zoom === ZOOMS.at(-1)} onClick={() => step(1)}><Plus size={14} /></button>
        </>}
        <button type="button" className="table-action" aria-label={t("html.reload")} title={t("html.reload")} onClick={() => setAttempt(attempt + 1)}><RotateCcw size={14} /></button>
        <button type="button" className="table-action" aria-label={saveLabel} title={saveLabel} disabled={save.state === "saving"} onClick={() => void save.save()}><Download size={14} /></button>
      </div>
    </div>
    {saveFailed}
  </>;
  return <div className="flex flex-col gap-2">
    <PdfFrame data={data} name={name} zoom={zoom} onPage={showPage} onKey={(key) => key === "Escape" ? onClose() : zoomKey(key)} toolbar={toolbar} recovery={recovery} />
  </div>;
}
