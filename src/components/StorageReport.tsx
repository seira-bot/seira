import { useEffect, useState } from "react";

import { intlLocale, t } from "@/lib/i18n";
import { api } from "@/state/store";
import type { BotStorage, StorageReport } from "../../shared/storage-report";
import { SettingRow, SettingsEmptyRow, SettingsGroup, SettingsRows } from "./SettingsPrimitives";

const UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

export function storageSize(bytes: number): string {
  let value = bytes, unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) { value /= 1024; unit++; }
  const digits = unit === 0 || value >= 10 ? 0 : 1;
  return `${new Intl.NumberFormat(intlLocale(), { maximumFractionDigits: digits }).format(value)} ${UNITS[unit]}`;
}

export function storageSplit(bot: BotStorage): string {
  return t("settings.storage.split", { folder: storageSize(bot.botFolderBytes), threads: storageSize(bot.threadFilesBytes), sessions: storageSize(bot.engineSessionsBytes) });
}

/** The answer of a read, `null` while it runs, `false` when the server refuses it or it fails. */
function useRead<T>(path: string): T | null | false {
  const [value, setValue] = useState<T | null | false>(null);
  useEffect(() => {
    let live = true;
    setValue(null);
    api(path).then((body) => { if (live) setValue(body as T); }).catch(() => { if (live) setValue(false); });
    return () => { live = false; };
  }, [path]);
  return value;
}

const Size = ({ bytes }: { bytes: number }) => <span className="shrink-0 text-[14px] tabular-nums text-ink">{storageSize(bytes)}</span>;

/** Settings → Data: the disk space of each bot the viewer manages, biggest first. Read only. */
export function StorageReportSettings() {
  const report = useRead<StorageReport>("/api/storage");
  if (report === false) return null;
  return (
    <SettingsGroup label={t("settings.storage.title")} block="storage-report" description={t("settings.storage.help")}>
      <SettingsRows>
        {report === null ? <SettingsEmptyRow>{t("settings.storage.measuring")}</SettingsEmptyRow> : <>
          {report.bots.map((bot) => (
            <div key={bot.botId} data-storage-bot={bot.botId}>
              <SettingRow title={bot.name} subtitle={storageSplit(bot)}><Size bytes={bot.totalBytes} /></SettingRow>
            </div>
          ))}
          <div data-storage-other="updater"><SettingRow title={t("settings.storage.updater")}><Size bytes={report.updaterBytes} /></SettingRow></div>
          <div data-storage-other="tmp"><SettingRow title={t("settings.storage.tmp")}><Size bytes={report.tmpBytes} /></SettingRow></div>
        </>}
      </SettingsRows>
    </SettingsGroup>
  );
}

/** A bot's settings: the disk space it uses. Absent for someone who may not manage it. */
export function BotStorageCard({ botId }: { botId: string }) {
  const answer = useRead<{ bot: BotStorage | null }>(`/api/bots/${encodeURIComponent(botId)}/storage`);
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
    </div>
  );
}
