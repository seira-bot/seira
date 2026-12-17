import { BookmarkPlus, ChevronDown, ChevronUp, ListChecks, XCircle } from "lucide-react";
import { useId, useState } from "react";

import { t } from "@/lib/i18n";
import { runSummary, unwrapShell, type RunSkill, type RunStep } from "@/lib/verify-steps";

export function VerifyCard({
  steps,
  canSave,
  skill,
  onJump,
  onSave,
}: {
  steps: RunStep[];
  canSave: boolean;
  skill: RunSkill;
  onJump: (stepId: string) => void;
  onSave: () => void;
}) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  if (steps.length === 0) return null;
  const summary = runSummary(steps);
  const failed = steps.filter((step) => step.status === "failed");
  const showFailed = open && failed.length > 0;
  return (
    <section aria-label={t("chat.verify.aria")} className="flex flex-col items-start gap-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <span className="ui-chip border border-hairline/40 bg-panel text-ink-secondary">
          <ListChecks size={12} aria-hidden="true" />
          <span role="status" aria-live="polite" aria-atomic="true">{summary.rest}</span>
        </span>
        {failed.length > 0 && (
          <button
            type="button"
            onClick={() => setOpen((current) => !current)}
            aria-expanded={showFailed}
            aria-controls={showFailed ? listId : undefined}
            className="ui-pill text-danger"
          >
            {t("chat.verify.failed", { count: summary.failed })}
            {showFailed ? <ChevronUp size={12} aria-hidden="true" /> : <ChevronDown size={12} aria-hidden="true" />}
          </button>
        )}
        {skill ? (
          <span className="text-[12px] text-ink-secondary">{t(skill === "saved" ? "chat.verify.saved" : "chat.verify.staged")}</span>
        ) : canSave && (
          <button type="button" onClick={onSave} title={t("chat.verify.saveHint")} className="ui-pill">
            <BookmarkPlus size={12} aria-hidden="true" />
            {t("chat.verify.save")}
          </button>
        )}
      </div>
      {showFailed && (
        <ol id={listId} aria-label={t("chat.verify.failedSteps")} className="flex w-[26rem] max-w-full flex-col rounded-xl border border-hairline/40 bg-raised p-1">
          {failed.map((step) => {
            const command = unwrapShell(step.command);
            return (
              <li key={step.id}>
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    onJump(step.id);
                  }}
                  title={step.command}
                  aria-label={t("chat.verify.jump", { step: step.label })}
                  className="flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left outline-none hover:bg-raised-hover focus-visible:ring-2 focus-visible:ring-accent/60"
                >
                  <XCircle size={14} aria-hidden="true" className="shrink-0 text-danger" />
                  <span className="shrink-0 text-[13px] font-medium">{step.label}</span>
                  {step.verified && (
                    <span className="shrink-0 text-[11px] uppercase tracking-wide text-success">{t("chat.verify.verifiedTag")}</span>
                  )}
                  <code className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink-secondary">{command}</code>
                </button>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
