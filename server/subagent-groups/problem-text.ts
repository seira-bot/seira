// Why a proposed group was refused, in words for the bot that proposed it.
import type { ChoiceProblem, GroupProblem, RefusedChoice } from "./plan.ts";

const CHOICE: Record<ChoiceProblem, string> = {
  unknown_provider: "no AI provider here has that name",
  model_not_offered: "no provider offers that model",
  ambiguous: "more than one provider matches, so name the provider's instanceId",
  not_approved: "the person has not allowed it for groups of helper tasks",
  denied_by_policy: "it is not allowed on this server",
  unavailable: "its provider is not available now",
  signed_out: "its provider is signed out",
  model_blocked: "its account's organization has turned it off",
  cli_update_needed: "its CLI needs an update first",
  effort_unsupported: "its provider does not take that effort",
  variant_unsupported: "it does not have that variant",
  access_unsupported: "its provider cannot hold a helper to that file access",
  level_unsupported: "its provider cannot run a helper at that approval level",
  account_unknown: "its provider does not say which account it uses",
};

function choiceText({ choice, reason, matches }: RefusedChoice): string {
  const name = `${choice.provider === undefined ? "" : `${choice.provider} / `}${choice.model}`;
  const found = matches?.length ? ` (${[...new Set(matches.map(({ instanceId }) => instanceId))].join(", ")})` : "";
  return `${name}: ${CHOICE[reason]}${found}`;
}

export function groupProblemText(problem: GroupProblem): string {
  switch (problem.code) {
    case "invalid": return `${problem.path || "The proposal"}: ${problem.detail}.`;
    case "duplicate_task": return `Task "${problem.taskId}": another task has the same id.`;
    case "unknown_prerequisite": return `Task "${problem.taskId}": it waits for "${problem.prerequisite}", which is not in the group.`;
    case "cycle": return `Tasks ${problem.taskIds.map((id) => `"${id}"`).join(", ")}: they wait for each other.`;
    case "access_not_in_job": return `Task "${problem.taskId}": the job "${problem.job}" cannot have the access "${problem.access}".`;
    case "writes_without_access": return `Task "${problem.taskId}": it names files to change, but its access is not "write".`;
    case "writes_missing": return `Task "${problem.taskId}": it changes files, so "writes" must name them.`;
    case "invalid_write_path": return `Task "${problem.taskId}": "${problem.path}" is not a plain path inside the folder of this chat.`;
    case "blocked_write_path": return `Task "${problem.taskId}": changes to "${problem.path}" are never brought into the folder, because git or an AI engine takes programs or instructions from there. Say what should change there in the chat instead.`;
    case "overlapping_writes": return `Tasks "${problem.taskIds[0]}" and "${problem.taskIds[1]}": both would change "${problem.paths[1]}".`;
    case "level_not_allowed": return `Task "${problem.taskId}": it cannot run at the approval level "${problem.approvalMode}" here.`;
    case "writes_not_allowed": return `Task "${problem.taskId}": helpers cannot change files in this chat.`;
    case "no_model": return `Task "${problem.taskId}": it has no model to run on. ${problem.refused.map(choiceText).join("; ")}.`;
  }
}
