import { ASK_USER_QUESTION_TOOL, ASK_USER_TOOL, askQuestionSummary, parseAskQuestions, type AskQuestion } from "../../shared/ask-question.ts";
import { askInputSummary } from "../tool-summary.ts";

export interface Ask {
  id: string;
  kind: "permission" | "question";
  tool: string;
  input: Record<string, unknown>;
  at: number;
}
export type AskBehavior = "allow" | "deny" | "answer";
export type AskResolutionSource = "user" | "timeout" | "system";

export const DENY_TIMEOUT_NOTE =
  "Seira: nobody answered this permission request in time. Skip this action and finish what you can without it.";
export const DUPLICATE_ASK_ID_NOTE = "Seira: duplicate ask id — skipping this request.";

export function systemEndedReply(kind: Ask["kind"]): { behavior: AskBehavior; message: string } {
  return kind === "question"
    ? { behavior: "answer", message: "Seira: the turn is ending — wrap up." }
    : { behavior: "deny", message: "Seira: the turn ended" };
}

export function askQuestions(ask: Ask): AskQuestion[] | null {
  return ask.tool === ASK_USER_QUESTION_TOOL || ask.tool === ASK_USER_TOOL ? parseAskQuestions(ask.input) : null;
}

export function askSummary(ask: Ask): string {
  const questions = askQuestions(ask);
  if (questions) return askQuestionSummary(questions);
  return askInputSummary(ask.input) ?? ask.tool ?? "tool";
}
