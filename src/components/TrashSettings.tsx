import { useCallback, useEffect, useRef, useState } from "react";
import { t } from "@/lib/i18n";
import { ApiError } from "@/state/api";
import { deleteTrashedThread, listTrashedThreads, restoreTrashedThread, trashDaysLeft, type TrashedThread } from "@/lib/trash";
import { useStore } from "@/state/store";
import { ConfirmDialog } from "./ConfirmDialog";
import { SettingRow, SettingsEmptyRow, SettingsGroup, SettingsRows } from "./SettingsPrimitives";

const quietButton = "flex h-7 items-center justify-center rounded-full bg-raised px-3.5 text-[13px] font-medium leading-4 text-ink hover:bg-raised-hover disabled:opacity-40";
const keyOf = (entry: TrashedThread) => `${entry.kind}:${entry.ownerId}:${entry.task.threadId}`;

export function TrashSettings({ now = Date.now }: { now?: () => number }) {
  const { dispatch } = useStore();
  const [entries, setEntries] = useState<TrashedThread[] | null>(null);
  const [error, setError] = useState("");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<TrashedThread | null>(null);
  const returnFocus = useRef<HTMLButtonElement | null>(null);

  const load = useCallback(async (keepError = false) => {
    try {
      setEntries(await listTrashedThreads());
      if (!keepError) setError("");
    } catch {
      setError(t("settings.trash.loadError"));
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const run = async (entry: TrashedThread, action: (entry: TrashedThread) => Promise<void>) => {
    setBusyKey(keyOf(entry));
    setError("");
    try {
      await action(entry);
      setEntries((current) => current?.filter((candidate) => keyOf(candidate) !== keyOf(entry)) ?? null);
    } catch (cause) {
      setError(cause instanceof Error && !(cause instanceof ApiError && cause.status === 409) ? cause.message : t("settings.trash.actionError"));
      void load(true);
    } finally {
      setBusyKey(null);
    }
  };

  const current = now();
  const title = (entry: TrashedThread) => entry.task.title || t("settings.trash.untitled");

  return <SettingsGroup label={t("settings.trash.title")} block="trash" description={t("settings.trash.subtitle")}>
    <SettingsRows>
      {entries === null && !error && <SettingsEmptyRow>{t("settings.trash.loading")}</SettingsEmptyRow>}
      {entries?.length === 0 && <SettingsEmptyRow>{t("settings.trash.empty")}</SettingsEmptyRow>}
      {entries?.map((entry) => {
        const days = trashDaysLeft(entry.purgeAt, current);
        const busy = busyKey === keyOf(entry);
        return <SettingRow key={keyOf(entry)} title={title(entry)}
          subtitle={`${entry.ownerName} · ${t(days === 1 ? "settings.trash.daysLeft.one" : "settings.trash.daysLeft.many", { days })}`}>
          <div className="flex shrink-0 items-center gap-1.5">
            <button type="button" disabled={busy} onClick={() => void run(entry, (target) => restoreTrashedThread(target, target.task.threadId, dispatch))} className={quietButton}>
              {t("settings.trash.restore")}
            </button>
            <button type="button" disabled={busy} onClick={(event) => { returnFocus.current = event.currentTarget; setDeleting(entry); }} className={`${quietButton} text-danger`}>
              {t("settings.trash.deleteNow")}
            </button>
          </div>
        </SettingRow>;
      })}
    </SettingsRows>
    {error && <p role="alert" className="px-4 text-[12px] leading-4 text-danger">{error}</p>}
    <ConfirmDialog open={deleting !== null} title={t("settings.trash.deleteNowTitle")} body={t("settings.trash.deleteNowBody")} confirmLabel={t("settings.trash.deleteNow")}
      onCancel={() => setDeleting(null)} returnFocusRef={returnFocus}
      onConfirm={() => { const target = deleting; setDeleting(null); if (target) void run(target, (entry) => deleteTrashedThread(entry, entry.task.threadId, dispatch)); }} />
  </SettingsGroup>;
}
