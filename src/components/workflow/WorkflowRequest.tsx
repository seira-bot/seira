import { useState } from "react";
import { Send } from "lucide-react";

import type { WorkflowGraph } from "../../../shared/workflows";
import { t } from "@/lib/i18n";
import { askBot } from "@/lib/template-share";
import { botIdsOf } from "@/lib/workflow-graph";
import { useStore, type Bot } from "@/state/store";
import { useTeamPeople } from "@/state/team-people";
import { Select } from "../Select";

export function WorkflowRequest({ bots, workflowId, graph, disabled, onRequest }: {
  bots: Bot[];
  workflowId: string;
  graph: WorkflowGraph;
  disabled: boolean;
  onRequest: () => void;
}) {
  const { dispatch } = useStore();
  const team = useTeamPeople();
  const [request, setRequest] = useState("");
  const [chosen, setChosen] = useState("");
  const owners = botIdsOf(graph);
  const choices = bots.filter((bot) => owners.every((id) => id === bot.id));
  const target = choices.find((bot) => bot.id === chosen) ?? choices.find((bot) => bot.chiefOfStaff) ?? choices[0];
  if (team) return null;
  if (!target) return <p className="text-[12px] text-ink-secondary">{t("workflow.review.manual")}</p>;
  return (
    <form className="mt-auto space-y-2 border-t border-hairline/40 pt-4" onSubmit={(event) => {
      event.preventDefault();
      if (disabled || !request.trim()) return;
      onRequest();
      askBot(dispatch, target.id, undefined, t("workflow.review.prompt", { id: workflowId, request: request.trim() }));
    }}>
      <label htmlFor="workflow-request" className="block font-medium">{t("workflow.review.ask")}</label>
      <textarea id="workflow-request" dir="auto" value={request} rows={3} maxLength={2000} onChange={(event) => setRequest(event.target.value)}
        className="w-full rounded-lg border border-hairline/50 bg-inset px-3 py-2" placeholder={t("workflow.review.requestHint")} />
      <div className="flex items-center justify-between gap-2">
        <Select variant="pill" aria-label={t("workflow.panel.bot")} value={target.id} onChange={(event) => setChosen(event.target.value)}>
          {choices.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
        </Select>
        <button type="submit" className="ui-button shrink-0" disabled={disabled || !request.trim()}>
          <Send size={14} aria-hidden />{t("workflow.review.send")}
        </button>
      </div>
    </form>
  );
}
