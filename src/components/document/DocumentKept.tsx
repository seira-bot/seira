import { Check, Copy, Undo2, X } from "lucide-react";
import { DOMSerializer, Fragment, Slice } from "prosemirror-model";
import { useLayoutEffect, useRef } from "react";

import { useCopyFeedback } from "@/lib/copy-text";
import { t } from "@/lib/i18n";
import { copiedText } from "./document-clipboard";
import type { KeptVersion } from "./document-kept";
import { documentSchema } from "./document-schema";

const drawing = DOMSerializer.fromSchema(documentSchema);

/** The person's own version of a block, under the newer one that the page shows. */
export function DocumentKept({ version, onPutBack, onDismiss }: { version: KeptVersion; onPutBack?(): void; onDismiss(): void }) {
  const words = useRef<HTMLDivElement>(null);
  const { node } = version;
  const { state, copy } = useCopyFeedback(copiedText(new Slice(Fragment.from(node), 0, 0)));
  useLayoutEffect(() => {
    const block = drawing.serializeNode(node) as HTMLElement;
    block.removeAttribute("data-document-block");
    words.current!.replaceChildren(block);
  }, [node]);
  return (
    <div role="group" aria-label={t("document.kept.title")} data-document-kept={version.id} className="my-1.5 rounded-xl border border-hairline bg-raised p-3 whitespace-normal">
      <p className="text-[13px] leading-[18px] text-ink-secondary">{t("document.kept.title")}</p>
      <div ref={words} className="doc-surface mt-1 max-h-60 overflow-y-auto" />
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {onPutBack && <button type="button" onClick={onPutBack} className="ui-button ui-button-sm"><Undo2 size={16} aria-hidden />{t("document.kept.putBack")}</button>}
        <button type="button" onClick={copy} className="ui-button ui-button-sm">
          {state === "copied" ? <Check size={16} aria-hidden /> : <Copy size={16} aria-hidden />}
          <span aria-live="polite">{t(state === "copied" ? "code.copied" : state === "failed" ? "common.copyFailed" : "code.copy")}</span>
        </button>
        <button type="button" onClick={onDismiss} className="ui-button ui-button-sm"><X size={16} aria-hidden />{t("document.dismiss")}</button>
      </div>
    </div>
  );
}
