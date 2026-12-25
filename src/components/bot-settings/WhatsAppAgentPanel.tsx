import { useEffect, useRef, useState } from "react";

import { t } from "@/lib/i18n";
import { withCode } from "@/lib/server-error";
import type { LocaleKey } from "@/locales";
import { ApiError } from "@/state/api";
import { api } from "@/state/store";
import { buttonCls } from "../bot-panel/rows";
import { SETTINGS_INPUT } from "../SettingsPrimitives";

export interface WhatsAppAgentAnswer {
  available?: boolean;
  state?: string;
  canUndo?: boolean;
}

/** The server's plain refusal codes. Anything else gets one generic line, so no error text can carry the key. */
const errorLabels = new Map<string, LocaleKey>([
  ["bad_key", "botWhatsAppAgent.error.badKey"],
  ["key_rejected", "botWhatsAppAgent.error.keyRejected"],
  ["used_elsewhere", "botWhatsAppAgent.error.usedElsewhere"],
  ["unreachable", "botWhatsAppAgent.error.unreachable"],
  ["not_connected", "botWhatsAppAgent.error.notConnected"],
  ["not_creator", "botWhatsAppAgent.error.notCreator"],
  ["rate_limited", "botWhatsAppAgent.error.rateLimited"],
  ["uncertain", "botWhatsAppAgent.error.uncertain"],
  ["forbidden", "botWhatsAppAgent.error.forbidden"],
  ["undo_expired", "botWhatsAppAgent.error.undoExpired"],
  ["not_set_up", "botWhatsAppAgent.error.notSetUp"],
  ["not_available_here", "botWhatsAppAgent.error.notAvailableHere"],
]);

const failure = (error: unknown): LocaleKey => {
  const code = error instanceof ApiError ? error.body?.code : undefined;
  return (typeof code === "string" ? errorLabels.get(code) : undefined) ?? "botWhatsAppAgent.error.generic";
};

type Notice = { kind: "ok" | "error"; label: LocaleKey; errorCode?: unknown };

export function WhatsAppAgentPanel({ botId, answer, onAnswer }: {
  botId: string;
  answer: WhatsAppAgentAnswer;
  onAnswer: (next: WhatsAppAgentAnswer) => void;
}) {
  const base = `/api/bots/${encodeURIComponent(botId)}/whatsapp-agent`;
  const [key, setKey] = useState("");
  const [replacing, setReplacing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const undoTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const setUp = answer.state !== undefined && answer.state !== "not_set_up";
  const asking = !setUp || replacing;

  useEffect(() => () => clearTimeout(undoTimer.current), []);

  /** One action at a time. The key leaves the field as soon as it is sent, whatever the answer is. */
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setNotice(null);
    try {
      await work();
    } catch (error) {
      setNotice({ kind: "error", label: failure(error), errorCode: error instanceof ApiError ? error.body?.errorCode : undefined });
    } finally {
      setBusy(false);
    }
  };

  const save = () => {
    const sent = key.trim();
    setKey("");
    void run(async () => {
      const next = await api<WhatsAppAgentAnswer>(base, { method: "PUT", body: JSON.stringify({ key: sent }) });
      clearTimeout(undoTimer.current);
      setReplacing(false);
      onAnswer(next);
      setNotice({ kind: "ok", label: "botWhatsAppAgent.saved" });
    });
  };

  const check = () => void run(async () => {
    onAnswer(await api<WhatsAppAgentAnswer>(`${base}/check`, { method: "POST" }));
  });

  const sendTest = () => void run(async () => {
    await api(`${base}/test`, { method: "POST" });
    setNotice({ kind: "ok", label: "botWhatsAppAgent.testSent" });
  });

  const remove = () => void run(async () => {
    const removed = await api<{ undoMs?: number }>(base, { method: "DELETE" });
    setReplacing(false);
    onAnswer({ ...answer, state: "not_set_up", canUndo: true });
    setNotice({ kind: "ok", label: "botWhatsAppAgent.removed" });
    clearTimeout(undoTimer.current);
    if (typeof removed.undoMs === "number") {
      undoTimer.current = setTimeout(() => onAnswer({ ...answer, state: "not_set_up", canUndo: false }), removed.undoMs);
    }
  });

  const undo = () => void run(async () => {
    clearTimeout(undoTimer.current);
    onAnswer(await api<WhatsAppAgentAnswer>(`${base}/restore`, { method: "POST" }));
    setNotice({ kind: "ok", label: "botWhatsAppAgent.restored" });
  });

  return (
    <div className="flex flex-col gap-2 px-3.5 pb-3" data-panel-row="whatsapp-agent-actions">
      {asking && (
        <form
          className="flex items-center gap-2"
          onSubmit={(event) => { event.preventDefault(); if (key.trim() && !busy) save(); }}
        >
          <input
            type="password"
            name="whatsapp-agent-key"
            autoComplete="off"
            spellCheck={false}
            maxLength={4096}
            value={key}
            disabled={busy}
            placeholder={t("botWhatsAppAgent.keyPlaceholder")}
            aria-label={t("botWhatsAppAgent.keyLabel")}
            onChange={(event) => setKey(event.target.value)}
            className={SETTINGS_INPUT}
          />
          <button type="submit" className={buttonCls} disabled={busy || key.trim() === ""}>
            {t(setUp ? "botWhatsAppAgent.saveKey" : "botWhatsAppAgent.connect")}
          </button>
          {replacing && (
            <button type="button" className={buttonCls} disabled={busy} onClick={() => { setReplacing(false); setKey(""); }}>
              {t("botWhatsAppAgent.cancel")}
            </button>
          )}
        </form>
      )}
      {setUp && !replacing && (
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={buttonCls} disabled={busy} onClick={check}>{t("botWhatsAppAgent.check")}</button>
          <button type="button" className={buttonCls} disabled={busy} onClick={sendTest}>{t("botWhatsAppAgent.test")}</button>
          <button type="button" className={buttonCls} disabled={busy} onClick={() => { setReplacing(true); setNotice(null); }}>{t("botWhatsAppAgent.replace")}</button>
          <button type="button" className={buttonCls} disabled={busy} onClick={remove}>{t("botWhatsAppAgent.remove")}</button>
        </div>
      )}
      {!setUp && answer.canUndo === true && (
        <div>
          <button type="button" className={buttonCls} disabled={busy} onClick={undo}>{t("botWhatsAppAgent.undo")}</button>
        </div>
      )}
      {notice && (
        <p role={notice.kind === "error" ? "alert" : "status"} className={notice.kind === "error" ? "text-[13px] text-danger" : "text-[13px] text-ink-secondary"}>
          {withCode(t(notice.label), notice.errorCode)}
        </p>
      )}
    </div>
  );
}
