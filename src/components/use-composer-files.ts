import { useCallback, useRef, useState, type ClipboardEvent, type ComponentProps, type RefObject, type SetStateAction } from "react";
import { intakeFilesWithNotice } from "@/lib/attach-notice";
import type { CitationAttachment } from "@/lib/citations";
import {
  appendPastedText,
  clipboardFilesToAttach,
  clipboardHasImages,
  clipboardImageFiles,
  composerShouldRefocus,
  discardUnsentUpload,
  imageBytesLeft,
  imageSlotsLeft,
  imagesThatFit,
  isLongPaste,
  pasteAttachment,
  releaseAttachmentImagePreview,
  type Attachment,
  type PasteAttachment,
} from "@/lib/composer-attachments";
import { uploadDraftImage } from "@/lib/composer-uploads";
import { appendDraftAttachments, changeDraftAttachmentPending, keepDraftWorkspace, useDraftAttachmentPending } from "@/lib/drafts";
import { t } from "@/lib/i18n";
import { threadTokenFromPaste, threadTokenSpacing } from "@/lib/thread-refs";
import { ComposerAttachments, pathForFile } from "./ComposerAttachments";
import { useThreadRefs } from "./ThreadRefs";

/** The files of one message draft: the file picker, what a paste or a drop adds, and the chips above the box. */
export function useComposerFiles({ draftId, text, caret, onEdit, attachments, setAttachments, allowImages, inputRef, onError }: {
  draftId: string;
  text: string;
  caret: number;
  onEdit: (text: string, caret: number) => void;
  attachments: Attachment[];
  setAttachments: (next: SetStateAction<Attachment[]>) => void;
  allowImages: boolean;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  /** Where a refused paste is told. The line above the chips when absent. */
  onError?: (message: string) => void;
}) {
  const { threads, currentBotId } = useThreadRefs();
  const pending = useDraftAttachmentPending(draftId);
  const [notice, setNotice] = useState<string | null>(null);
  const fail = onError ?? setNotice;
  const pickerRef = useRef<HTMLInputElement>(null);
  const caretRef = useRef(0);
  caretRef.current = caret;
  const add = useCallback((next: Attachment[]) => appendDraftAttachments(draftId, next), [draftId]);
  const uploadImage = useCallback((file: File) => uploadDraftImage(draftId, file), [draftId]);

  const editAndFocus = (next: string, at: number) => {
    onEdit(next, at);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(at, at);
    });
  };
  const refocus = () => {
    requestAnimationFrame(() => {
      const input = inputRef.current;
      if (!input || input.disabled || !composerShouldRefocus(document.activeElement, input)) return;
      const at = Math.min(caretRef.current, input.value.length);
      input.focus();
      input.setSelectionRange(at, at);
    });
  };
  const remove = (id: string) => {
    const removed = attachments.find((attachment) => attachment.id === id);
    if (removed?.kind === "image") releaseAttachmentImagePreview(removed);
    if (removed) discardUnsentUpload(removed);
    setAttachments((prev) => prev.filter((attachment) => attachment.id !== id));
  };
  const showInBox = (attachment: PasteAttachment) => {
    const next = appendPastedText(text, attachment.text);
    setAttachments((prev) => prev.filter((a) => a.id !== attachment.id));
    editAndFocus(next, next.length);
  };

  const pick = async (picked: FileList | readonly File[] | null) => {
    if (!picked?.length) return;
    const inPlace = keepDraftWorkspace();
    changeDraftAttachmentPending(draftId, true);
    try {
      const { attachments: added, notice: refused } = await intakeFilesWithNotice(Array.from(picked), {
        allowImages,
        getPath: pathForFile,
        uploadImage: (file) => inPlace(() => uploadImage(file)),
        imageSlots: imageSlotsLeft(attachments),
        imageBytes: imageBytesLeft(attachments),
      });
      if (added.length) inPlace(() => add(added));
      if (refused) setNotice(refused);
    } finally {
      changeDraftAttachmentPending(draftId, false);
    }
    refocus();
  };

  const pasteImages = async (images: File[]) => {
    const kept = imagesThatFit(images, imageSlotsLeft(attachments), setNotice, imageBytesLeft(attachments));
    changeDraftAttachmentPending(draftId, true);
    try {
      for (const result of await Promise.allSettled(kept.map(uploadImage))) {
        if (result.status === "rejected") fail(result.reason instanceof Error ? result.reason.message : "image upload failed");
      }
    } finally {
      changeDraftAttachmentPending(draftId, false);
    }
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const pastedFiles = clipboardFilesToAttach(e.clipboardData);
    if (pastedFiles.length > 0) {
      e.preventDefault();
      void pick(pastedFiles);
      return;
    }
    const imageFiles = clipboardImageFiles(e.clipboardData);
    if (imageFiles.length > 0 || clipboardHasImages(e.clipboardData)) {
      e.preventDefault();
      if (!allowImages) fail(t("composer.error.noImages"));
      else if (!imageFiles.length) fail(t("composer.error.clipboardImage"));
      else void pasteImages(imageFiles);
      return;
    }
    const pasted = e.clipboardData.getData("text/plain");
    const start = e.currentTarget.selectionStart ?? text.length;
    const end = e.currentTarget.selectionEnd ?? start;
    const reference = threadTokenFromPaste(pasted, threads, currentBotId);
    if (reference) {
      e.preventDefault();
      const { lead, trail } = threadTokenSpacing(text, start, end);
      const token = lead + reference.token + trail;
      editAndFocus(text.slice(0, start) + token + text.slice(end), start + token.length);
      return;
    }
    if (!isLongPaste(pasted)) return;
    e.preventDefault();
    if (start !== end) onEdit(`${text.slice(0, start)}${text.slice(end)}`, start);
    setAttachments((prev) => [...prev, pasteAttachment(pasted)]);
  };

  const tray: ComponentProps<typeof ComposerAttachments> = {
    items: attachments,
    onAdd: add,
    onRemove: remove,
    onChangeCitation: (citation: CitationAttachment) => setAttachments((current) => current.map((one) => one.id === citation.id ? citation : one)),
    onDisplayInChatBox: showInBox,
    allowImages,
    notice,
    onNotice: setNotice,
    onPendingChange: (waiting) => changeDraftAttachmentPending(draftId, waiting),
    uploadImage,
  };
  const picker: ComponentProps<"input"> = {
    ref: pickerRef,
    type: "file",
    multiple: true,
    className: "hidden",
    onChange: (e) => {
      void pick(e.target.files);
      // Reset so picking the same file again still fires onChange.
      e.target.value = "";
    },
  };
  return { pending, fail, onPaste, tray, picker, browse: () => pickerRef.current?.click() };
}
