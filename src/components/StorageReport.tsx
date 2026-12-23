import { useEffect, useState, type ComponentProps } from "react";

import { t } from "@/lib/i18n";
import { api } from "@/state/store";
import type { BotStorage, StorageReport } from "../../shared/storage-report";
import { ChatCleanupSetting } from "./ChatCleanupSetting";
import { ClearBotButton, ClearHistoryButton } from "./ClearHistory";
import { FreeSpaceButton, freeTmp, freeUpdates } from "./FreeSpace";
import { storageSize } from "./storage-size";
import { SettingRow, SettingsEmptyRow, SettingsGroup, SettingsRows } from "./SettingsPrimitives";

export function storageSplit(bot: BotStorage): string {
  return t("settings.storage.split", { folder: storageSize(bot.botFolderBytes), threads: storageSize(bot.threadFilesBytes), sessions: storageSize(bot.engineSessionsBytes) });
}

/** The answer of a read, `null` while it runs, `false` when the server refuses it or it fails. */
function useRead<T>(path: string, round: number): T | null | false {
  const [value, setValue] = useState<T | null | false>(null);
  useEffect(() => {
    let live = true;
    setValue(null);
    api(path).then((body) => { if (live) setValue(body as T); }).catch(() => { if (live) setValue(false); });
    return () => { live = false; };
  }, [path, round]);
  return value;
}

/** A size that belongs to no bot, with a way to free it. The button stays after it freed all, for what it says. */
function OtherSize({ kind, bytes, measuring, free, onFreed }: { kind: "updater" | "tmp"; bytes: number; measuring: boolean; free?: ComponentProps<typeof FreeSpaceButton>["free"]; onFreed: () => void }) {
  const [offered, setOffered] = useState(false);
  if (bytes > 0 && !offered) setOffered(true);
  return (
    <div data-storage-other={kind}>
      <SettingRow title={t(`settings.storage.${kind}`)}>
        <Size bytes={bytes} measuring={measuring} />
        {free && offered && <FreeSpaceButton kind={kind} free={free} onFreed={onFreed} />}
      </SettingRow>
    </div>
  );
}

const Size = ({ bytes, measuring }: { bytes: number; measuring: boolean }) => <span className="shrink-0 text-[14px] tabular-nums text-ink">{measuring ? t("settings.storage.measuring") : storageSize(bytes)}</span>;

/** Settings → Data: the disk space of each bot the viewer manages, biggest first, and a clear of their chat history. */
export function StorageReportSettings() {
  const [round, setRound] = useState(0);
  const read = useRead<StorageReport>("/api/storage", round);
  // The rows stay while the sizes are measured again, or what a button just said would go with them.
  const [last, setLast] = useState<StorageReport | null>(null);
  if (read && read !== last) setLast(read);
  const report = read || last || read, measuring = read === null;
  const again = () => setRound((current) => current + 1);
  if (report === false) return null;
  return (
    <SettingsGroup label={t("settings.storage.title")} block="storage-report" description={t("settings.storage.help")}>
      <SettingsRows>
        {report === null ? <SettingsEmptyRow>{t("settings.storage.measuring")}</SettingsEmptyRow> : <>
          {report.bots.map((bot) => (
            <div key={bot.botId} data-storage-bot={bot.botId}>
              <SettingRow title={bot.name} subtitle={storageSplit(bot)}><Size bytes={bot.totalBytes} measuring={measuring} /></SettingRow>
            </div>
          ))}
          <OtherSize kind="updater" bytes={report.updaterBytes} measuring={measuring} free={freeUpdates()} onFreed={again} />
          <OtherSize kind="tmp" bytes={report.tmpBytes} measuring={measuring} free={freeTmp} onFreed={again} />
        </>}
        <SettingRow title={t("settings.clearHistory.title")} subtitle={t("settings.clearHistory.help")}>
          <ClearHistoryButton bot={null} onCleared={again} />
        </SettingRow>
        <ChatCleanupSetting />
      </SettingsRows>
    </SettingsGroup>
  );
}

/** A bot's settings: the disk space it uses. Absent for someone who may not manage it. */
export function BotStorageCard({ botId, name }: { botId: string; name: string }) {
  const [round, setRound] = useState(0);
  const answer = useRead<{ bot: BotStorage | null }>(`/api/bots/${encodeURIComponent(botId)}/storage`, round);
  if (answer === false || (answer !== null && !answer.bot)) return null;
  const bot = answer?.bot;
  const parts = [
    [t("settings.storage.botFolder"), bot?.botFolderBytes],
    [t("settings.storage.threadFiles"), bot?.threadFilesBytes],
    [t("settings.storage.engineSessions"), bot?.engineSessionsBytes],
  ] as const;
  return (
    <div data-bot-storage="" className="mt-3 rounded-xl bg-card p-4">
      <div className="flex items-baseline justify-between gap-3">
        <div className="text-[15px] font-medium text-ink">{t("settings.storage.botTitle")}</div>
        <div className="text-[15px] tabular-nums text-ink">{bot ? storageSize(bot.totalBytes) : t("settings.storage.measuring")}</div>
      </div>
      <div className="mt-3 grid grid-cols-3 gap-3 text-[13px]">
        {parts.map(([label, bytes]) => (
          <div key={label}>
            <div className="text-[12px] uppercase tracking-wide text-ink-secondary">{label}</div>
            <div className="mt-0.5 tabular-nums text-ink">{bytes === undefined ? "—" : storageSize(bytes)}</div>
          </div>
        ))}
      </div>
      <div className="mt-2 text-[12px] text-ink-secondary">{t("settings.storage.botHelp")}</div>
      <div className="mt-3 flex flex-wrap items-start justify-end gap-2">
        <ClearHistoryButton bot={{ id: botId, name }} onCleared={() => setRound((current) => current + 1)} />
        <ClearBotButton bot={{ id: botId, name }} onCleared={() => setRound((current) => current + 1)} />
      </div>
    </div>
  );
}
