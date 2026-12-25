import { ExternalLink, Pencil, Unlink } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { t } from "@/lib/i18n";
import { SAFE_LINK } from "./document-schema";

/** An address as people type it, made whole: "seira.bot" and "a@b.co" work too. Null when it is no web or mail address. */
export function linkAddress(typed: string): string | null {
  const text = typed.trim();
  if (!text || /\s/.test(text)) return null;
  if (SAFE_LINK.test(text)) return URL.canParse(text) ? text : null;
  if (/^[a-z][a-z\d+.-]*:(?!\d)/i.test(text)) return null;
  if (/^[^@/]+@[^@/]+\.[^@/.]+$/.test(text)) return `mailto:${text}`;
  return /^(localhost|[^/]+\.[^/.]+)(:\d+)?(\/|$|\?|#)/i.test(text) && URL.canParse(`https://${text}`) ? `https://${text}` : null;
}

/** The address of a link: to read and open, or to write. */
export function DocumentLink({ href, editing, onEdit, onSave, onClose }: { href: string; editing: boolean; onEdit(): void; onSave(href: string): void; onClose(): void }) {
  const [text, setText] = useState(href);
  const field = useRef<HTMLInputElement>(null);
  // Not autoFocus: the place it floats at is hidden until it is measured, and a hidden field takes no focus.
  useEffect(() => { if (editing) field.current?.select(); }, [editing]);
  const address = linkAddress(text);
  const surface = "popover-surface flex max-w-[min(360px,calc(100vw-32px))] items-center gap-1 rounded-[var(--radius-menu)] border border-hairline/50 bg-menu p-1 shadow-lg";
  if (!editing) return (
    <div data-document-link className={surface} onMouseDown={(event) => event.preventDefault()}>
      <span dir="ltr" className="min-w-0 flex-1 truncate px-2 text-[13px] leading-5 text-ink-secondary">{href}</span>
      {SAFE_LINK.test(href) && <a href={href} target="_blank" rel="noreferrer noopener" aria-label={t("document.link.open")} title={t("document.link.open")} className="ui-icon-button"><ExternalLink size={16} aria-hidden /></a>}
      <button type="button" aria-label={t("document.link.edit")} title={t("document.link.edit")} onClick={onEdit} className="ui-icon-button"><Pencil size={16} aria-hidden /></button>
      <button type="button" aria-label={t("document.link.remove")} title={t("document.link.remove")} onClick={() => onSave("")} className="ui-icon-button"><Unlink size={16} aria-hidden /></button>
    </div>
  );
  return (
    <form data-document-link className={surface} onSubmit={(event) => { event.preventDefault(); if (address) onSave(address); }}
      onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); } }}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) onClose(); }}>
      <input ref={field} dir="ltr" value={text} onChange={(event) => setText(event.target.value)} inputMode="url" aria-label={t("document.link.address")} placeholder={t("document.link.address")}
        className="w-[240px] min-w-0 flex-1 bg-transparent px-2 py-1 text-[13px] leading-5 text-ink outline-none placeholder:text-ink-tertiary" />
      <button type="submit" disabled={!address} className="ui-button ui-button-sm">{t("document.link.save")}</button>
    </form>
  );
}
