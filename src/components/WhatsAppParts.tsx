import { type ReactNode, useEffect } from "react";
import { Loader2, Lock } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useWhatsAppChatChoices, type WhatsAppNames } from "@/lib/whatsapp-chats";

export const pill = "inline-flex h-8 shrink-0 items-center justify-center gap-2 rounded-full bg-control/80 px-3 text-[13px] font-medium leading-5 text-ink transition-colors hover:bg-raised-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-50";
export const primaryPill = "inline-flex h-8 shrink-0 items-center justify-center gap-2 rounded-full bg-ink px-3 text-[13px] font-medium leading-5 text-app transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-50";
export const iconButton = "inline-flex size-8 shrink-0 items-center justify-center rounded-full text-ink-secondary transition-colors hover:bg-raised-hover hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus";
export const labelClass = "text-[13px] font-medium leading-5 text-ink";
export const hintClass = "text-[12px] leading-4 text-ink-tertiary";

/** The `ref` of an error that appears below what the person used, where the list or the tab around it can cut it off. */
export const bringInView = (node: HTMLElement | null): void => node?.scrollIntoView({ block: "nearest" });

/**
 * The chats of the number with a box each. A chosen chat that is not in the list yet stays chosen. After the server
 * refused a chat that is not there, the list is read again, and only its chats and the `saved` ones stay chosen.
 */
export function ChatChoices({ numberId, names, chosen, saved = [], refused, max, onChange }: {
  numberId: string;
  names: WhatsAppNames;
  chosen: ReadonlySet<string>;
  /** The chats that the server has for this choice now. */
  saved?: readonly string[];
  /** How often the server refused the choice. */
  refused: number;
  max: number;
  onChange: (chosen: ReadonlySet<string>) => void;
}) {
  const { chats, more, failed, round, showMore } = useWhatsAppChatChoices(numberId, names, refused);
  useEffect(() => {
    if (round === 0 || !chats) return;
    const there = new Set([...saved, ...chats.map(({ id }) => id)]);
    onChange(new Set([...chosen].filter((id) => there.has(id))));
    // Once for each refusal, not for each box that the person ticks later.
  }, [round]);
  const full = chosen.size >= max;
  return (
    <fieldset className="flex flex-col gap-1.5">
      <legend className={cn(labelClass, "mb-1.5")}>{t("apps.whatsapp.numbers.scope.chosen", { count: chosen.size })}</legend>
      {chats === null && !failed && (
        <p role="status" className="inline-flex items-center gap-2 text-[13px] leading-5 text-ink-secondary">
          <Loader2 size={14} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
          {t("apps.whatsapp.link.waiting")}
        </p>
      )}
      {failed && <p role="alert" className="text-[12px] leading-4 text-danger">{t("apps.whatsapp.holder.chatsFailed")}</p>}
      {chats?.length === 0 && <p className={hintClass}>{t("apps.whatsapp.chats.empty")}</p>}
      {chats && chats.length > 0 && (
        <ul className="flex flex-col rounded-xl border border-hairline/40 p-1">
          {chats.map((chat) => {
            const checked = chosen.has(chat.id);
            return (
              <li key={chat.id}>
                <label className="flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 text-[13px] leading-5 text-ink hover:bg-raised/60">
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={full && !checked}
                    onChange={() => {
                      const next = new Set(chosen);
                      if (!next.delete(chat.id)) next.add(chat.id);
                      onChange(next);
                    }}
                    className="size-4 shrink-0 accent-[var(--color-ink)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                  />
                  <span dir="auto" className="min-w-0 truncate">{chat.name}</span>
                  {chat.private && <Lock size={12} role="img" aria-label={t("apps.whatsapp.chats.private")} className="shrink-0 text-ink-tertiary" />}
                </label>
              </li>
            );
          })}
        </ul>
      )}
      {more && <button type="button" onClick={showMore} className={cn(pill, "self-start")}>{t("apps.whatsapp.chats.more")}</button>}
      {chosen.size === 0 && <p className={hintClass}>{t("apps.whatsapp.holder.chooseOne")}</p>}
    </fieldset>
  );
}

export function Row({ label, hint, hintId, children }: { label: ReactNode; hint?: string; hintId?: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 py-2.5">
      <div className="min-w-0 text-[13px] leading-5 text-ink">
        {label}
        {hint && <p id={hintId} className={hintClass}>{hint}</p>}
      </div>
      <div className="flex min-w-0 shrink-0 items-center gap-2 text-end text-[13px] leading-5 text-ink-secondary tabular-nums">{children}</div>
    </div>
  );
}
