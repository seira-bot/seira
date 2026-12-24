import { Check, CircleAlert, Loader2, X } from "lucide-react";

import { activeLocale, t } from "@/lib/i18n";
import type { WhatsAppImport, WhatsAppImportState } from "../../shared/whatsapp-import";

const TITLE = {
  running: "apps.whatsapp.import.running",
  stopped: "apps.whatsapp.import.stopped",
  done: "apps.whatsapp.import.done",
} as const satisfies Record<WhatsAppImportState, string>;

const NOTE = {
  running: "apps.whatsapp.import.runningNote",
  stopped: "apps.whatsapp.import.stoppedNote",
  done: null,
} as const satisfies Record<WhatsAppImportState, string | null>;

function Mark({ state }: { state: WhatsAppImportState }) {
  if (state === "done") return <Check size={16} strokeWidth={2.5} aria-hidden="true" className="mt-0.5 shrink-0 text-success" />;
  if (state === "stopped") return <CircleAlert size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-warning" />;
  return <Loader2 size={16} aria-hidden="true" className="mt-0.5 shrink-0 animate-spin text-ink-secondary motion-reduce:animate-none" />;
}

/** How far each number is with its older messages. WhatsApp does not say how many there are, so there is no percentage. */
export function WhatsAppImportCards({ imports, onClose }: { imports: readonly WhatsAppImport[]; onClose: (number: string) => void }) {
  if (imports.length === 0) return null;
  return (
    <ul className="flex shrink-0 flex-col gap-2">
      {imports.map(({ number, state, messages, chats }) => {
        const note = NOTE[state];
        return (
          <li key={number} data-whatsapp-import={state} className="flex items-start gap-2.5 rounded-xl bg-raised px-3 py-2.5">
            <Mark state={state} />
            <div className="min-w-0 flex-1">
              {/* Only the state is announced: the counts change every few seconds. */}
              <p role="status" className="text-[13px] font-medium leading-5 text-ink">{t(TITLE[state])}</p>
              <p className="text-[12px] leading-4 text-ink-secondary tabular-nums">
                {t("apps.whatsapp.import.counts", { messages: messages.toLocaleString(activeLocale()), chats: chats.toLocaleString(activeLocale()) })}
              </p>
              {note && <p className="mt-1 text-[12px] leading-4 text-ink-tertiary">{t(note)}</p>}
            </div>
            <button
              type="button"
              onClick={() => onClose(number)}
              aria-label={t("apps.whatsapp.import.close")}
              title={t("apps.whatsapp.import.close")}
              className="inline-flex size-7 shrink-0 items-center justify-center rounded-full text-ink-secondary transition-colors hover:bg-raised-hover hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
            >
              <X size={14} aria-hidden="true" />
            </button>
          </li>
        );
      })}
    </ul>
  );
}
