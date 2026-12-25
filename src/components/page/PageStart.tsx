import { ArrowUp } from "lucide-react";
import { useId, useState, type ReactNode } from "react";

import { t } from "@/lib/i18n";

export interface PageStartCard { id: string; label: string; body?: string; icon: ReactNode }

/** What an empty page shows first: one question to ask the bot, a few ready starts, and a way to begin alone. */
export function PageStart({ title, body, placeholder, cards, blankLabel, onAsk, onCard, onBlank, more }: {
  title: string;
  body: string;
  placeholder: string;
  cards: readonly PageStartCard[];
  blankLabel: string;
  onAsk: (text: string) => void;
  onCard: (id: string) => void;
  onBlank: () => void;
  /** Other ways to begin, beside the blank one. */
  more?: ReactNode;
}) {
  const [text, setText] = useState("");
  const heading = useId();
  const ask = () => { const words = text.trim(); if (words) { setText(""); onAsk(words); } };
  return (
    <section aria-labelledby={heading} data-page-start className="@container/pagestart mx-auto flex w-full max-w-[640px] flex-col gap-5 px-5 py-10">
      <div className="flex flex-col gap-1">
        <h2 id={heading} className="text-[1.375rem] font-semibold leading-tight text-ink">{title}</h2>
        <p className="text-[14px] leading-5 text-ink-secondary">{body}</p>
      </div>
      <form className="flex items-end gap-2 rounded-2xl border border-hairline/60 bg-panel p-2 focus-within:border-focus" onSubmit={(event) => { event.preventDefault(); ask(); }}>
        <textarea value={text} rows={2} dir="auto" placeholder={placeholder} aria-label={placeholder} onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); ask(); } }}
          className="min-w-0 flex-1 resize-none bg-transparent px-2 py-1 text-[15px] leading-6 text-ink outline-none placeholder:text-ink-tertiary" />
        <button type="submit" disabled={!text.trim()} aria-label={t("page.start.ask")} title={t("page.start.ask")}
          className="flex size-9 shrink-0 items-center justify-center rounded-full bg-ink text-app disabled:opacity-40"><ArrowUp size={18} aria-hidden /></button>
      </form>
      <div className="grid gap-2 @min-[30rem]/pagestart:grid-cols-3">
        {cards.map((card) => (
          <button key={card.id} type="button" onClick={() => onCard(card.id)}
            className="flex items-start gap-3 rounded-xl border border-hairline/60 bg-panel p-3 text-start hover:bg-raised @min-[30rem]/pagestart:flex-col">
            <span aria-hidden className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-raised text-ink">{card.icon}</span>
            <span className="min-w-0">
              <span className="block text-[14px] font-semibold leading-5 text-ink">{card.label}</span>
              {card.body && <span className="block text-[13px] leading-[18px] text-ink-secondary">{card.body}</span>}
            </span>
          </button>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={onBlank} className="ui-button ui-button-sm">{blankLabel}</button>
        {more}
      </div>
    </section>
  );
}
