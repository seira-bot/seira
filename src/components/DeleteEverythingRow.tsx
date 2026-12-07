import { useState } from "react";

import { productName } from "@/lib/brand";
import { t } from "@/lib/i18n";
import { SettingRow } from "./SettingsPrimitives";

/** The person confirms in a native dialog that main shows; this row only asks main to start. */
export function DeleteEverythingRow() {
  const [state, setState] = useState<"idle" | "asking" | "closing" | "failed">("idle");

  const start = async () => {
    if (!window.ogb?.deleteEverything || state === "asking" || state === "closing") return;
    setState("asking");
    try {
      setState((await window.ogb.deleteEverything()) === "started" ? "closing" : "idle");
    } catch {
      setState("failed");
    }
  };

  return (
    <SettingRow
      title={t("settings.startOver.title")}
      subtitle={t("settings.startOver.subtitle")}
      message={state === "closing" ? <p role="status" className="text-ink-secondary">{t("settings.startOver.closing", { app: productName() })}</p>
        : state === "failed" ? <p role="alert" className="text-danger">{t("settings.startOver.failed")}</p> : undefined}
    >
      <button type="button" onClick={() => void start()} disabled={state === "asking" || state === "closing"} aria-label={t("settings.startOver.title")}
        data-delete-everything className="ui-button !bg-danger !text-danger-ink">
        {t("settings.startOver.button")}
      </button>
    </SettingRow>
  );
}
