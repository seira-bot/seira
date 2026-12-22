import { use, useMemo, useState } from "react";

import { stepCountLabel } from "@/lib/activity-runs";
import { contextReading } from "@/lib/context-usage";
import { intlLocale, t } from "@/lib/i18n";
import { formatDuration } from "@/lib/usage-trace";
import { visibleMessages, type Bot } from "@/state/store";
import { traceRootId } from "../../../shared/usage-trace";
import { currentContext } from "../ComposerContextMenu";
import { TraceDialog } from "../usage/TraceView";
import { InPanelSidePane } from "./side-pane-root";

/** Steps, time, tokens and cost of the open thread's newest finished turn: in Panel they live in pane 4, not under
 * each turn in the chat. Run log adds View trace. Outside pane 4 it draws nothing. */
export function PanelLastTurn({ bot, trace = false }: { bot: Bot; trace?: boolean }) {
  const inPane = use(InPanelSidePane);
  const [tracing, setTracing] = useState(false);
  const messages = useMemo(() => visibleMessages(bot), [bot]);
  const digest = useMemo(() => messages.findLast((message) => message.kind === "digest" && message.digest)?.digest, [messages]);
  if (!inPane) return null;
  const reading = currentContext(bot, messages);
  const context = contextReading(reading?.tokens, reading?.window);
  const parts: string[] = [];
  if (digest) {
    parts.push(stepCountLabel(digest.toolCalls ?? digest.tools.reduce((sum, tool) => sum + tool.count, 0)));
    if (digest.durationMs > 0) parts.push(formatDuration(digest.durationMs));
    if (digest.usage) parts.push(t("panel.lastTurn.tokens", { count: (digest.usage.input + digest.usage.output).toLocaleString(intlLocale()) }));
    const cost = digest.usage?.costUsd;
    if (typeof cost === "number") parts.push(new Intl.NumberFormat(intlLocale(), { style: "currency", currency: "USD", maximumFractionDigits: 4 }).format(cost));
  }
  if (context?.percent !== undefined) parts.push(t("contextMenu.button", { percent: context.percent }));
  return (
    <section data-panel-last-turn="" aria-label={t("panel.lastTurn.title")} className="shrink-0 border-t border-hairline/40 px-4 py-3 text-[0.8125rem]">
      <h3 className="text-[0.75rem] font-semibold text-ink-secondary">{t("panel.lastTurn.title")}</h3>
      <p className="mt-1 tabular-nums text-ink">{parts.length > 0 ? parts.join(" · ") : t("panel.lastTurn.none")}</p>
      {trace && digest && (
        <button type="button" data-testid="view-trace" onClick={() => setTracing(true)}
          className="mt-1.5 text-[0.75rem] text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">
          {t("trace.view")}
        </button>
      )}
      {tracing && digest && <TraceDialog id={traceRootId(digest.threadId, digest.turnId)} at={digest.at} onClose={() => setTracing(false)} />}
    </section>
  );
}
