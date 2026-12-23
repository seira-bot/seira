import { useRef, useState } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { api } from "@/state/store";
import type { SpaceFreed } from "../../shared/storage-report";
import { ConfirmDialog } from "./ConfirmDialog";
import { storageSize } from "./storage-size";

type Freed = SpaceFreed | { waiting: true };

/** How this window frees the old update downloads: only the app itself knows if one still waits, and only on its own page. */
export const freeUpdates = (): (() => Promise<Freed>) | undefined => window.ogb?.updateDownloads?.free;
export const freeTmp = () => api("/api/storage/tmp/clear", { method: "POST", body: "{}" }) as Promise<SpaceFreed>;

/** "Free up…" beside a size: asks first, then says how much went and what stays. */
export function FreeSpaceButton({ kind, free, onFreed }: { kind: "updater" | "tmp"; free: () => Promise<Freed>; onFreed: () => void }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const button = useRef<HTMLButtonElement>(null);

  const run = async () => {
    setBusy(true);
    try {
      const done = await free();
      if ("waiting" in done) setResult({ ok: false, text: t("settings.freeSpace.waiting") });
      else {
        const left = done.leftBytes > 0 ? ` ${t("settings.freeSpace.left", { size: storageSize(done.leftBytes) })}` : "";
        setResult({ ok: true, text: t("settings.freeSpace.done", { size: storageSize(done.freedBytes) }) + left });
        onFreed();
      }
    } catch {
      setResult({ ok: false, text: t("settings.freeSpace.failed") });
    } finally {
      setBusy(false);
      setOpen(false);
    }
  };

  return <>
    <div className="flex flex-col items-end gap-1.5">
      <button ref={button} type="button" data-free-space={kind} onClick={() => { setResult(null); setOpen(true); }} className="ui-button">{t("settings.freeSpace.open")}</button>
      {result && <p role={result.ok ? "status" : "alert"} className={cn("max-w-[340px] text-right text-[12px] leading-4", result.ok ? "text-success" : "text-danger")}>{result.text}</p>}
    </div>
    <ConfirmDialog open={open} pending={busy} returnFocusRef={button}
      title={t(`settings.freeSpace.${kind}Title`)} body={t(`settings.freeSpace.${kind}Body`)}
      confirmLabel={busy ? t("settings.freeSpace.freeing") : t("settings.freeSpace.confirm")}
      onCancel={() => { if (!busy) setOpen(false); }} onConfirm={() => void run()} />
  </>;
}
