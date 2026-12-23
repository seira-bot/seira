import { useEffect, useRef, useState } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { api } from "@/state/store";
import { HISTORY_AGES, type BotCleared, type HistoryAge, type HistoryCleared, type HistoryPreview } from "../../shared/storage-report";
import { ConfirmDialog } from "./ConfirmDialog";
import { Select } from "./Select";
import { SETTINGS_INLINE_INPUT } from "./SettingsPrimitives";
import { storageSize } from "./storage-size";

const conversations = (key: "found" | "cleared" | "running" | "filesLeft" | "pending", count: number) => t(`settings.clearHistory.${key}.${count === 1 ? "one" : "many"}`, { count });

const outcome = (done: HistoryCleared) => [t("settings.clearHistory.done", { cleared: conversations("cleared", done.cleared), freed: storageSize(done.freedBytes) }),
  ...(done.running ? [conversations("running", done.running)] : []), ...(done.filesLeft ? [conversations("filesLeft", done.filesLeft)] : []), ...(done.pending ? [conversations("pending", done.pending)] : [])].join(" ");

/** What would go, with its size: conversations found, or that there is none. */
export function HistoryFound({ preview, error, none }: { preview: HistoryPreview | null; error: string; none: string }) {
  if (error) return <span role="alert" className="text-danger">{error}</span>;
  return <span role="status" data-clear-history-preview className="text-ink">
    {!preview ? t("settings.storage.measuring") : preview.threads === 0 ? none : t("settings.clearHistory.frees", { found: conversations("found", preview.threads), size: storageSize(preview.bytes) })}
    {preview && preview.running > 0 && ` ${conversations("running", preview.running)}`}
  </span>;
}

/** "Clear chat history…" for one bot, or for every bot when `bot` is null: asks with the space it frees, then says what went. */
export function ClearHistoryButton({ bot, onCleared }: { bot: { id: string; name: string } | null; onCleared: () => void }) {
  const [open, setOpen] = useState(false);
  const [age, setAge] = useState<HistoryAge | null>(null);
  const [preview, setPreview] = useState<HistoryPreview | null>(null);
  const [error, setError] = useState("");
  const [clearing, setClearing] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const botId = bot?.id ?? null;

  useEffect(() => {
    if (!open) return;
    let live = true;
    setPreview(null);
    setError("");
    const query = new URLSearchParams({ ...(botId === null ? {} : { bot: botId }), ...(age === null ? {} : { days: String(age) }) });
    api(`/api/storage/history?${query}`)
      .then((body) => { if (live) setPreview(body as HistoryPreview); })
      .catch((cause) => { if (live) setError(cause instanceof Error ? cause.message : String(cause)); });
    return () => { live = false; };
  }, [open, age, botId]);

  const clear = async () => {
    if (!preview) return;
    setClearing(true);
    setError("");
    try {
      const done = await api("/api/storage/history/clear", { method: "POST", body: JSON.stringify({ bot: botId, before: preview.before }) }) as HistoryCleared;
      setResult({ ok: done.filesLeft + done.pending === 0, text: outcome(done) });
      setOpen(false);
      onCleared();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setClearing(false);
    }
  };

  return <>
    <div className="flex flex-col items-end gap-1.5">
      <button ref={button} type="button" data-clear-history={botId ?? "all"} onClick={() => { setResult(null); setAge(null); setOpen(true); }} className="ui-button">{t("settings.clearHistory.open")}</button>
      {result && <p role={result.ok ? "status" : "alert"} className={cn("max-w-[340px] text-right text-[12px] leading-4", result.ok ? "text-success" : "text-danger")}>{result.text}</p>}
    </div>
    <ConfirmDialog open={open} pending={clearing} confirmDisabled={!preview?.threads} returnFocusRef={button}
      title={bot ? t("settings.clearHistory.titleBot", { name: bot.name }) : t("settings.clearHistory.titleAll")}
      confirmLabel={clearing ? t("settings.clearHistory.clearing") : t("settings.clearHistory.confirm")}
      onCancel={() => { if (!clearing) setOpen(false); }} onConfirm={() => void clear()}
      body={<span className="flex flex-col gap-3">
        <span>{t("settings.clearHistory.body")}</span>
        <label className="flex flex-col gap-1 text-ink">
          {t("settings.clearHistory.age")}
          <Select value={age ?? ""} disabled={clearing} onChange={(event) => setAge(HISTORY_AGES.find((days) => String(days) === event.target.value) ?? null)}>
            <option value="">{t("settings.clearHistory.anyAge")}</option>
            {HISTORY_AGES.map((days) => <option key={days} value={days}>{t("settings.clearHistory.olderThan", { days })}</option>)}
          </Select>
        </label>
        <HistoryFound preview={preview} error={error} none={t("settings.clearHistory.none")} />
      </span>} />
  </>;
}

/** "Clear everything…" for one bot: its conversations, memory and skills, once the person has typed its name. */
export function ClearBotButton({ bot, onCleared }: { bot: { id: string; name: string }; onCleared: () => void }) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [preview, setPreview] = useState<HistoryPreview | null>(null);
  const [error, setError] = useState("");
  const [clearing, setClearing] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    let live = true;
    setPreview(null);
    setError("");
    api(`/api/storage/bot?${new URLSearchParams({ bot: bot.id })}`)
      .then((body) => { if (live) setPreview(body as HistoryPreview); })
      .catch((cause) => { if (live) setError(cause instanceof Error ? cause.message : String(cause)); });
    return () => { live = false; };
  }, [open, bot.id]);

  const clear = async () => {
    if (!preview) return;
    setClearing(true);
    setError("");
    try {
      const done = await api("/api/storage/bot/clear", { method: "POST", body: JSON.stringify({ bot: bot.id, before: preview.before, name: typed }) }) as BotCleared;
      setResult({ ok: done.memory === "cleared" && done.filesLeft + done.pending === 0, text: `${t(`settings.clearBot.memory.${done.memory}`)} ${outcome(done)}` });
      setOpen(false);
      onCleared();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setClearing(false);
    }
  };

  return <>
    <div className="flex flex-col items-end gap-1.5">
      <button ref={button} type="button" data-clear-bot={bot.id} onClick={() => { setResult(null); setTyped(""); setOpen(true); }} className="ui-button text-danger">{t("settings.clearBot.open")}</button>
      {result && <p role={result.ok ? "status" : "alert"} className={cn("max-w-[340px] text-right text-[12px] leading-4", result.ok ? "text-success" : "text-danger")}>{result.text}</p>}
    </div>
    <ConfirmDialog open={open} pending={clearing} confirmDisabled={!preview || typed.trim() !== bot.name.trim()} returnFocusRef={button}
      title={t("settings.clearBot.title", { name: bot.name })}
      confirmLabel={clearing ? t("settings.clearHistory.clearing") : t("settings.clearBot.confirm")}
      onCancel={() => { if (!clearing) setOpen(false); }} onConfirm={() => void clear()}
      body={<span className="flex flex-col gap-3">
        <span>{t("settings.clearBot.body")}</span>
        <HistoryFound preview={preview} error={error} none={t("settings.clearBot.none", { size: storageSize(preview?.bytes ?? 0) })} />
        <label className="flex flex-col gap-1 text-ink">
          {t("settings.clearBot.type", { name: bot.name })}
          <input type="text" data-clear-bot-name value={typed} disabled={clearing} autoComplete="off" spellCheck={false}
            onChange={(event) => setTyped(event.target.value)} className={cn(SETTINGS_INLINE_INPUT, "w-full text-left")} />
        </label>
      </span>} />
  </>;
}
