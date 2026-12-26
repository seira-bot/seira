import { Loader2 } from "lucide-react";
import { useRef, useState } from "react";

import { GUEST_EDITING, startsPrivateKey, type GuestEditing, type GuestRefusal, type SecretFinding } from "../../../shared/document-guests";
import { t } from "@/lib/i18n";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import type { LocaleKey } from "@/locales";
import { api, ApiError } from "@/state/api";
import { guestsPath, useGuestEditing } from "@/state/document-guests";

const EVERY_MS = 5_000;
const REFUSED: Partial<Record<GuestRefusal, LocaleKey>> = {
  unavailable: "page.guests.unavailable", guest_limit: "page.guests.limit", document_changed: "page.guests.changed",
  cancelled: "page.guests.cancelled", check_failed: "page.guests.checkFailed", stop_unsaved: "page.guests.stopUnsaved",
};

interface Found { found: SecretFinding[]; more: number }

/** What a check found, each text once and exactly as the document has it. */
function FoundTexts({ found, more }: Found) {
  const texts = [...new Set(found.map(({ text }) => text))];
  return (
    <>
      <ul className="flex max-h-40 flex-col gap-1 overflow-y-auto">
        {texts.map((text) => <li key={text}><code dir="auto" className="line-clamp-3 rounded-lg bg-inset px-2 py-1 text-[12px] text-ink [overflow-wrap:anywhere]">{text}</code></li>)}
      </ul>
      {more > 0 && <p className="text-ink-secondary">{t("page.guests.more", { count: more })}</p>}
      {texts.some(startsPrivateKey) && <p className="text-ink">{t("page.guests.key")}</p>}
    </>
  );
}

/** The part of Share where the person lets invited people edit a document, and stops it. `seq`: the change they see. */
export function GuestEditingSection({ documentId, seq }: { documentId: string; seq: number }) {
  const { editing, failed, ended, load, replace } = useGuestEditing(documentId, GUEST_EDITING, EVERY_MS);
  const section = useRef<HTMLElement>(null);
  const [busy, setBusy] = useState<"start" | "allow" | "stop" | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [asks, setAsks] = useState<Found | null>(null);
  /** The texts the person allowed here. The server keeps its own list once editing is on. */
  const [allowed, setAllowed] = useState<readonly string[]>([]);
  if (!GUEST_EDITING) return null;
  const status = editing?.status ?? null;
  if (!editing) return failed ? <p role="alert" className="text-ink-secondary">{t("page.share.failed")}</p> : null;
  if (!editing.offered && !status && !ended) return null;

  const run = async (what: "start" | "allow" | "stop", send: () => Promise<GuestEditing>) => {
    // The button pressed is disabled next, and Escape and Tab work only from inside the dialog.
    section.current?.focus();
    setBusy(what);
    setRefusal(null);
    try {
      replace(await send());
      setAsks(null);
    } catch (error) {
      const body = (error instanceof ApiError ? error.body ?? {} : {}) as { code?: GuestRefusal; found?: SecretFinding[]; more?: number };
      if (body.code === "secrets" && body.found) setAsks({ found: body.found, more: body.more ?? 0 });
      else setRefusal(t((body.code && REFUSED[body.code]) ?? "page.guests.failed"));
      await load();
    }
    setBusy(null);
  };
  const start = (allow: readonly string[]) => {
    setAllowed(allow);
    void run("start", () => api<GuestEditing>(guestsPath(documentId), { method: "POST", body: JSON.stringify({ seq, ...(allow.length ? { allow } : {}) }) }));
  };
  const allow = (found: readonly SecretFinding[]) => {
    const texts = [...new Set(found.map(({ text }) => text))];
    void run("allow", async () => {
      const answer = await api<GuestEditing>(`${guestsPath(documentId)}/allow`, { method: "POST", body: JSON.stringify({ allow: texts }) });
      setAllowed((before) => [...new Set([...before, ...texts])]);
      return answer;
    });
  };
  const stop = () => {
    setAsks(null);
    setAllowed([]);
    void run("stop", () => api<GuestEditing>(guestsPath(documentId), { method: "DELETE" }));
  };

  const spinner = <Loader2 size={14} aria-hidden className="animate-spin motion-reduce:animate-none" />;
  const open = status?.state === "open", held = open ? status.held : undefined;
  const waits = held?.found.filter(({ text }) => !allowed.includes(text)) ?? [];
  return (
    <section ref={section} tabIndex={-1} aria-label={t("page.guests.title")} aria-busy={busy !== null || undefined} data-guest-editing={status?.state ?? "off"} className="flex flex-col gap-2 border-t border-hairline/40 pt-3 outline-none!">
      <h3 className="text-[14px] font-semibold">{t("page.guests.title")}</h3>
      {!open && <p className="text-ink-secondary">{t("page.guests.intro")}</p>}
      <p className="text-ink-secondary">{t(editing.team ? "page.guests.botsTeam" : "page.guests.bots")}</p>
      {open && (
        <p role="status" className="text-ink">
          {t(status.connected ? "page.guests.on" : "page.guests.offline")}{status.connected && status.editors > 0 && ` ${t(status.editors === 1 ? "page.guests.editor" : "page.guests.editors", { count: status.editors })}`}
        </p>
      )}
      {status?.state === "ending" && <p role="status" className="text-ink">{t("page.guests.ending")}</p>}
      {!status && ended && <p role="status" className="text-ink">{t("page.guests.ended")}</p>}
      {held && (held.failed || waits.length === 0
        ? <p role="status" className="text-ink">{t(held.failed ? "page.guests.heldFailed" : "page.guests.again")}</p>
        : (
          <div role="alert" className="flex flex-col gap-2">
            <p className="text-ink">{t("page.guests.held")}</p>
            <FoundTexts found={waits} more={held.more} />
          </div>
        ))}
      {!open && asks && (
        <div role="alert" className="flex flex-col gap-2">
          <p className="text-ink">{t("page.guests.found")}</p>
          <FoundTexts {...asks} />
        </div>
      )}
      {refusal && <p role="alert" className="text-ink">{refusal}</p>}
      {busy === "start" && <p role="status" className="text-ink-secondary">{t("page.guests.checking")}</p>}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {/* Stop also ends a start that still checks, and tries again to save an end that was not saved. */}
        {(open || busy === "start" || status?.state === "ending") && (
          <button type="button" disabled={busy === "stop"} onClick={stop} className="ui-button">{busy === "stop" && spinner}{t(status || busy !== "start" ? "page.guests.stop" : "common.cancel")}</button>
        )}
        {waits.length > 0 && !held?.failed && (
          <button type="button" disabled={busy !== null} onClick={() => allow(waits)} className="ui-button">{busy === "allow" && spinner}{t("page.guests.allow")}</button>
        )}
        {!open && editing.offered && (
          <button type="button" disabled={busy !== null} onClick={() => start(asks ? [...new Set([...allowed, ...asks.found.map(({ text }) => text)])] : [])} className="ui-button">
            {busy === "start" && spinner}{t(asks ? "page.guests.allowStart" : "page.guests.start")}
          </button>
        )}
      </div>
    </section>
  );
}

/** A line over an open document while guests can edit it. */
export function GuestEditingLine({ documentId }: { documentId: string }) {
  const admin = useOwnerOrAdmin() === true;
  const { editing, ended } = useGuestEditing(documentId, GUEST_EDITING && admin);
  const status = editing?.status, open = status?.state === "open";
  if (!GUEST_EDITING || !admin || (!open && !ended)) return null;
  return (
    <p role="status" data-guest-line className="border-b border-hairline/40 bg-raised px-4 py-1.5 text-[13px] leading-[18px] text-ink">
      {t(!open ? "page.guests.ended" : status.held ? "page.guests.lineHeld" : "page.guests.line")}
    </p>
  );
}
