import { t } from "@/lib/i18n";
import { useStore } from "@/state/store";
import type { RoutineRequestCardData } from "../../shared/routine-request";

/** Where an automation's reports go now, under the card of a change that a bot was asked to make to it. */
export function TriggerDestination({ request }: { request: RoutineRequestCardData | undefined }) {
  const operation = request?.operation;
  if (operation?.action === "create" && operation.routine.resultsTo) return <Destination routineId={request?.resultId} />;
  if (operation?.action === "update" && operation.changes.resultsTo) return <Destination routineId={operation.routineId} />;
  return null;
}

function Destination({ routineId }: { routineId: string | undefined }) {
  const { state } = useStore();
  const routine = state.routines.find((candidate) => candidate.id === routineId);
  if (!routine) return null;
  const name = routine.resultsThreadId
    ? state.bots.find((bot) => bot.id === routine.botId)?.tasks?.find((task) => task.threadId === routine.resultsThreadId)?.title ?? t("routines.results.missing")
    : t(routine.resultsToMain || state.config?.team ? "routines.results.main" : "routines.results.auto");
  return <div data-trigger-destination className="mt-0.5 truncate pl-[22px] text-[12px] text-ink-secondary" title={name}>{t("routines.results.label")}: {name}</div>;
}
