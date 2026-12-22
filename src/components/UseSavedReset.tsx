import { useState } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { spendSavedReset, useEngineLimits, type EngineLimit } from "@/lib/limit-resets";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import type { LocaleKey } from "@/locales";
import type { ResetUseReport } from "../../shared/limit-reset";

const NOT_USED: Record<Exclude<ResetUseReport["outcome"], "reset">, LocaleKey> = {
  unavailable: "limits.resetUse.unavailable", refused: "limits.resetUse.unavailable", notAllowed: "limits.resetUse.unavailable",
  notAtLimit: "limits.resetUse.over", nothingToReset: "limits.resetUse.over", otherLimit: "limits.resetUse.otherLimit",
  noCredit: "limits.resetUse.none", alreadyRedeemed: "limits.resetUse.alreadyUsed", unsure: "limits.resetUse.unsure", cooldown: "limits.resetUse.wait",
};

export interface SavedResetLook { idle: string; button: string; note: string; confirming?: string }

/** The owner's or an admin's button that spends one saved reset, with its one confirmation in place. Shows only while
 * that Codex account is at its limit and has one. */
export function UseSavedReset({ limit, label, look, conversation, onUsed }: {
  limit: EngineLimit;
  label: string;
  look: SavedResetLook;
  /** The stopped conversation it is asked from, which carries on first. */
  conversation?: { botId: string; threadId: string };
  onUsed?: (report: ResetUseReport) => void;
}) {
  const allowed = useOwnerOrAdmin() === true;
  const [step, setStep] = useState<"idle" | "confirm" | "working">("idle");
  const [said, setSaid] = useState("");
  const usable = allowed && limit.driver === "codex" && limit.blocked && (limit.savedResets?.available ?? 0) > 0;
  const use = async () => {
    setStep("working");
    try {
      const report = await spendSavedReset(limit.engine, conversation);
      if (report.outcome !== "reset") setSaid(t(NOT_USED[report.outcome] ?? "limits.resetUse.unsure"));
      onUsed?.(report);
    } catch (cause) {
      setSaid(cause instanceof Error ? cause.message : t("limits.resetUse.unsure"));
    }
    setStep("idle");
  };
  if (!usable && !said && step === "idle") return null;
  return (
    <div data-use-saved-reset={step} className={cn("flex flex-col items-start gap-1.5", step !== "idle" && look.confirming)}>
      {step === "idle" ? usable && (
        <button type="button" onClick={() => { setSaid(""); setStep("confirm"); }} className={look.idle}>{label}</button>
      ) : (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <span className={look.note}>{t("limits.resetUse.final")}</span>
          <button type="button" autoFocus disabled={step === "working"} aria-busy={step === "working"} onClick={() => void use()} className={look.button}>
            {t("limits.resetUse.confirm")}
          </button>
          <button type="button" disabled={step === "working"} onClick={() => setStep("idle")} className={cn(look.button, "font-normal")}>{t("common.cancel")}</button>
        </div>
      )}
      {said && <p role="status" className={look.note}>{said}</p>}
    </div>
  );
}

const CHAT_BUTTON = "ui-button ui-button-md rounded-full border-danger/30 bg-transparent text-danger hover:bg-danger/15";
const CHAT_LOOK: SavedResetLook = { idle: CHAT_BUTTON, button: CHAT_BUTTON, note: "text-[13px] text-ink-secondary", confirming: "basis-full" };

/** On a turn that Codex's usage limit stopped. A server that can't carry the conversation on leaves that to Retry. */
export function UseSavedResetInChat({ engine, botId, threadId, onRetry }: { engine: string; botId: string; threadId: string; onRetry?: () => void }) {
  const limit = useEngineLimits().find((candidate) => candidate.engine === engine);
  if (!limit) return null;
  return (
    <UseSavedReset limit={limit} look={CHAT_LOOK} conversation={{ botId, threadId }} label={t("chat.limit.useSavedReset", { count: limit.savedResets?.available ?? 0 })}
      onUsed={(report) => { if (report.outcome === "reset" && !report.continued) onRetry?.(); }} />
  );
}
