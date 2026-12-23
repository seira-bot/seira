import { useEffect, useRef, useState } from "react";
import { LoaderCircle } from "lucide-react";
import { t } from "@/lib/i18n";
import { PDF_FRAME_SANDBOX, PDF_MAX_BYTES, PDF_MAX_PAGES, pdfFrameDocument, pdfFrameNonce, pdfRefusal, type PdfFailure } from "./pdf-document";

/** From a loaded engine to the first page. A small file can unpack to gigabytes, and ending the frame frees them. */
const FIRST_PAGE_MS = 20_000;

const failureText = (reason: PdfFailure) => ({
  size: () => t("pdf.tooLarge", { size: PDF_MAX_BYTES / 1024 / 1024 }),
  signature: () => t("pdf.notPdf"),
  password: () => t("pdf.password"),
  pages: () => t("pdf.tooManyPages", { count: PDF_MAX_PAGES }),
  failed: () => t("pdf.failed"),
})[reason]();

/** Draws a PDF that nobody vouches for. Security: the file is parsed and drawn only in a frame without the app's
 * origin or an address to load from; what the frame says back is read as a status, never shown or followed. */
export function PdfFrame({ data, name }: { data: Uint8Array; name: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [page, setPage] = useState<{ nonce: string; html: string } | null>(null);
  const [state, setState] = useState<"loading" | "shown" | PdfFailure>("loading");

  useEffect(() => {
    const refusal = pdfRefusal(data);
    setPage(null);
    setState(refusal ?? "loading");
    if (refusal) return;
    const nonce = pdfFrameNonce();
    let live = true;
    let sent = false;
    const end = (reason: PdfFailure) => {
      if (!live) return;
      stop();
      setPage(null);
      setState(reason);
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const engine = import("./pdf-engine");
    const onMessage = (event: MessageEvent) => {
      // The last file's frame can still be there: it must not get this one's bytes.
      const target = frame.current?.dataset.nonce === nonce ? frame.current.contentWindow?.[0] : undefined;
      if (!target || event.source !== target) return;
      const message = event.data as { type?: unknown; id?: unknown; name?: unknown; reason?: unknown } | null;
      if (message?.type === "ready" && !sent) {
        sent = true;
        void engine.then(({ worker }) => {
          if (!live) return;
          const copy = data.slice();
          const labels = { page: t("pdf.page"), pageFailed: t("pdf.pageFailed") };
          target.postMessage({ type: "open", data: copy, worker, maxPages: PDF_MAX_PAGES, labels }, "*", [copy.buffer]);
        });
      } else if (message?.type === "file") {
        void engine.then(({ pdfEngineFile }) => pdfEngineFile(message.name)).catch(() => null)
          .then((file) => { if (live) target.postMessage({ type: "file", id: message.id, data: file }, "*"); });
      } else if (message?.type === "shown") {
        clearTimeout(timer);
        setState("shown");
      } else if (message?.type === "failed") {
        end(message.reason === "password" || message.reason === "pages" ? message.reason : "failed");
      }
    };
    const stop = () => {
      live = false;
      clearTimeout(timer);
      window.removeEventListener("message", onMessage);
    };
    window.addEventListener("message", onMessage);
    engine.then(({ library, frame: script }) => {
      if (!live) return;
      timer = setTimeout(() => end("failed"), FIRST_PAGE_MS);
      setPage({ nonce, html: pdfFrameDocument({ library, frame: script, nonce }) });
    }, () => end("failed"));
    return stop;
  }, [data]);

  if (state !== "loading" && state !== "shown") return <p role="alert" className="p-8 text-center text-sm text-ink-secondary">{failureText(state)}</p>;
  return <div className="relative h-[72dvh] overflow-hidden rounded-lg border border-hairline/40 bg-inset">
    {page !== null && <iframe key={page.nonce} data-nonce={page.nonce} ref={frame} sandbox={PDF_FRAME_SANDBOX} referrerPolicy="no-referrer" srcDoc={page.html} title={t("pdf.frameTitle", { name })} className="size-full" />}
    {state === "loading" && <div role="status" className="absolute inset-0 flex items-center justify-center gap-2 bg-inset text-sm text-ink-secondary"><LoaderCircle size={16} className="animate-spin" />{t("pdf.loading")}</div>}
  </div>;
}
