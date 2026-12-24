import { useEffect, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from "react";
import { ClipboardPaste, File as FileIcon, LoaderCircle, MessageSquareText, X } from "lucide-react";
import { cn } from "@/lib/cn";
import {
  attachmentImageUrl,
  intakeFiles,
  imageBytesLeft,
  imageSlotsLeft,
  type Attachment,
  type PasteAttachment,
} from "@/lib/composer-attachments";
import { AttachmentPreviewDialog, previewImage, type PreviewImage } from "./AttachmentPreview";
import { CitationBadge } from "./CitationUI";
import type { CitationAttachment } from "@/lib/citations";
import { t } from "@/lib/i18n";
import { keepDraftWorkspace } from "@/lib/drafts";
import { attachNoticeText, pasteSummaryText, sizeText } from "@/lib/attach-notice";

/** Electron 32 removed File.path — only the preload can name a file. */
export function pathForFile(file: File): string {
  return window.ogb?.getPathForFile?.(file) ?? "";
}

const DROP_ZONE = "[data-file-drop-zone]";
/** The part of the page under the pointer that takes files for itself, also below the "drop to attach" cover; null is the rest of the window. */
function dropZoneAt(e: DragEvent): Element | null {
  for (const element of document.elementsFromPoint?.(e.clientX, e.clientY) ?? []) {
    const zone = element.closest(DROP_ZONE);
    if (zone) return zone;
  }
  return e.target instanceof Element ? e.target.closest(DROP_ZONE) : null;
}

export function ComposerAttachments({
  items,
  onAdd,
  onRemove,
  onChangeCitation,
  onDisplayInChatBox,
  allowImages = true,
  notice,
  onNotice,
  onPendingChange,
  uploadImage,
  dropZone,
  cards = true,
}: {
  /** false: the caller draws the `AttachmentCards` itself, inside its box. */
  cards?: boolean;
  items: Attachment[];
  onAdd: (attachments: Attachment[]) => void;
  onRemove: (id: string) => void;
  onChangeCitation: (citation: CitationAttachment) => void;
  onDisplayInChatBox: (attachment: PasteAttachment) => void;
  allowImages?: boolean;
  notice: string | null;
  onNotice: (notice: string | null) => void;
  onPendingChange?: (pending: boolean) => void;
  uploadImage: (file: File) => Promise<Attachment | null>;
  /** A positioned element with `data-file-drop-zone`: only files dropped on it come here. Absent: files dropped outside every such element. */
  dropZone?: RefObject<HTMLElement | null>;
}) {
  const [dragging, setDragging] = useState<"here" | "elsewhere" | null>(null);
  // dragenter/dragleave fire once per element crossed, so the overlay tracks depth.
  const depth = useRef(0);
  // A drop past the images the message can still take is left out with a notice.
  const imageSlots = imageSlotsLeft(items);
  const imageBytes = imageBytesLeft(items);
  const callbacks = useRef({ onAdd, onNotice, onPendingChange, allowImages, imageSlots, imageBytes, uploadImage });
  callbacks.current = { onAdd, onNotice, onPendingChange, allowImages, imageSlots, imageBytes, uploadImage };
  const pendingDrops = useRef(new Set<symbol>());

  useEffect(() => {
    const carriesFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");

    const place = (e: DragEvent) => dropZoneAt(e) === (dropZone?.current ?? null) ? "here" : "elsewhere";

    const onEnter = (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      depth.current += 1;
      setDragging(place(e));
    };
    const onLeave = (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      depth.current = Math.max(0, depth.current - 1);
      if (depth.current === 0) setDragging(null);
    };
    // Without preventDefault the window navigates to the dropped file.
    const onOver = (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      const over = place(e);
      if (over === "here") e.preventDefault();
      setDragging(over);
    };
    const onDrop = async (e: DragEvent) => {
      if (!carriesFiles(e)) return;
      depth.current = 0;
      setDragging(null);
      if (e.defaultPrevented || place(e) === "elsewhere") return;
      e.preventDefault();
      const files = Array.from(e.dataTransfer?.files ?? []);
      const inPlace = keepDraftWorkspace(), { uploadImage: upload } = callbacks.current;
      const operation = Symbol("attachment-drop");
      pendingDrops.current.add(operation);
      callbacks.current.onPendingChange?.(true);
      try {
        const { attachments, problems } = await intakeFiles(files, {
          allowImages: callbacks.current.allowImages,
          getPath: pathForFile,
          uploadImage: (file) => inPlace(() => upload(file)),
          imageSlots: callbacks.current.imageSlots,
          imageBytes: callbacks.current.imageBytes,
        });
        if (attachments.length) inPlace(() => callbacks.current.onAdd(attachments));
        const message = attachNoticeText(problems);
        if (message) callbacks.current.onNotice(message);
      } finally {
        if (pendingDrops.current.delete(operation)) callbacks.current.onPendingChange?.(false);
      }
    };

    window.addEventListener("dragenter", onEnter);
    window.addEventListener("dragleave", onLeave);
    window.addEventListener("dragover", onOver);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragenter", onEnter);
      window.removeEventListener("dragleave", onLeave);
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("drop", onDrop);
    };
  }, [dropZone]);

  return (
    <>
      {dragging && (
        // Hidden, not removed, while the pointer is elsewhere: a browser sends no dragleave from a removed element.
        <div data-drop-cover={dragging} className={cn("inset-0 z-50 flex items-center justify-center bg-black/45 p-10", dropZone ? "absolute" : "fixed", dragging === "elsewhere" && "invisible")}>
          <div className="rounded-2xl border-2 border-dashed border-accent/70 bg-panel/90 px-8 py-6 text-[14px] font-medium text-ink shadow-2xl">
            {t("composer.dropToAttach")}
          </div>
        </div>
      )}

      {notice && (
        <div className="mb-2 flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-[12px] text-warning">
          <span className="min-w-0 flex-1">{notice}</span>
          <button
            type="button"
            onClick={() => onNotice(null)}
            aria-label={t("composer.notice.dismiss")}
            className="shrink-0 rounded p-0.5"
          >
            <X size={12} />
          </button>
        </div>
      )}

      {cards && items.length > 0 && <div className="mb-2"><AttachmentCards items={items} onRemove={onRemove} onChangeCitation={onChangeCitation} onDisplayInChatBox={onDisplayInChatBox} /></div>}
    </>
  );
}

type CardProps = Pick<ComponentProps<typeof ComposerAttachments>, "items" | "onRemove" | "onChangeCitation" | "onDisplayInChatBox">;

/** What goes with the message, one 48px card each: name, kind and size, and a ×. */
export function AttachmentCards({ items, onRemove, onChangeCitation, onDisplayInChatBox }: CardProps) {
  const [preview, setPreview] = useState<PreviewImage | null>(null);
  if (items.length === 0) return null;
  return (
    <div data-attachment-cards className="flex flex-wrap gap-2">
      {items.map((a) => {
        if (a.kind === "citation") return <CitationBadge key={a.id} citation={a} onChange={onChangeCitation} onRemove={() => onRemove(a.id)} solid />;
        if (a.kind === "paste") {
          return (
            <Card key={a.id} kind="PASTED" name={t("composer.card.pasted")} detail={pasteSummaryText(a)} title={a.text.slice(0, 4000)} onRemove={() => onRemove(a.id)}
              picture={<ClipboardPaste size={16} aria-hidden="true" />}
              action={(
                <button type="button" onClick={() => onDisplayInChatBox(a)} aria-label={t("composer.chip.displayLabel")} title={t("composer.chip.display")} className={CARD_BUTTON}>
                  <MessageSquareText size={14} aria-hidden="true" />
                </button>
              )} />
          );
        }
        if (a.kind === "file") {
          return (
            <Card key={a.id} kind="FILE" name={a.name} detail={fileDetail(a.name, sizeText(a.size))} title={a.path} onRemove={() => onRemove(a.id)}
              picture={<FileIcon size={16} aria-hidden="true" />} />
          );
        }
        const open = () => {
          const image = previewImage(a.path, a.name);
          const src = image?.src ?? a.previewUrl;
          if (src) setPreview(image ?? { src, name: a.name });
        };
        return (
          <Card key={a.id} kind="IMAGE" name={a.name} title={a.name} onRemove={() => onRemove(a.id)}
            detail={a.uploading ? t("composer.chip.uploading") : t("composer.card.image", { size: sizeText(a.size) })}
            picture={(
              <button type="button" onClick={open} disabled={!attachmentImageUrl(a.path) && !a.previewUrl} aria-busy={a.uploading || undefined} aria-label={t("attach.previewAria", { name: a.name })}
                className="relative flex size-8 items-center justify-center overflow-hidden rounded-md bg-inset focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/60 disabled:cursor-default">
                <img src={attachmentImageUrl(a.path) ?? a.previewUrl} alt={a.name} loading="eager" fetchPriority="high" className="size-full object-cover" />
                {a.uploading && (
                  <span className="absolute inset-0 flex items-center justify-center bg-black/55 text-white">
                    <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
                  </span>
                )}
              </button>
            )} />
        );
      })}
      {preview && <AttachmentPreviewDialog image={preview} onClose={() => setPreview(null)} />}
    </div>
  );
}

const CARD_BUTTON = "flex size-6 shrink-0 items-center justify-center rounded-full text-ink-secondary hover:bg-ink/[0.08] hover:text-ink touch:size-9";

/** "PDF, 214 KB"; the size alone for a name with no short ending. */
function fileDetail(name: string, size: string): string {
  const ending = /\.([a-z0-9]{1,5})$/i.exec(name)?.[1];
  return ending ? t("composer.card.file", { type: ending.toUpperCase(), size }) : size;
}

function Card({ kind, name, detail, title, picture, action, onRemove }: {
  kind: "PASTED" | "FILE" | "IMAGE";
  name: string;
  detail: string;
  title: string;
  picture: ReactNode;
  action?: ReactNode;
  onRemove: () => void;
}) {
  return (
    <div data-attachment-card={kind} title={title} className="flex h-12 min-w-0 max-w-[260px] items-center gap-2.5 rounded-xl bg-ink/[0.05] ps-3 pe-1.5">
      <span className="flex shrink-0 items-center justify-center text-ink-secondary">{picture}</span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-medium leading-[18px] text-ink">{name}</span>
        <span className="block truncate text-[12px] leading-4 text-ink-secondary">{detail}</span>
      </span>
      <span className="flex shrink-0 items-center">
        {action}
        <button type="button" onClick={onRemove} aria-label={t(kind === "PASTED" ? "composer.chip.removePasted" : "composer.chip.removeFile")} className={CARD_BUTTON}>
          <X size={14} aria-hidden="true" />
        </button>
      </span>
    </div>
  );
}
