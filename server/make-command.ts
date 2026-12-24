import { DATA_CONTEXT_BLOCK } from "../shared/data-context.ts";
import { expandLearnTurnText } from "./skill-learn.ts";

// `/document`, `/sheet` and `/whiteboard <request>`: like /burst, a rewrite of this turn's text only; the transcript
// keeps what the person typed. The message box writes them for Make with a bot in its + menu.
const MAKE_COMMAND = /^\/(document|sheet|whiteboard)(?:\s+|$)([\s\S]*)$/i;

export type MakeKind = "document" | "sheet" | "whiteboard";

export function parseMakeCommand(text: string): { kind: MakeKind; request: string } | null {
  const match = MAKE_COMMAND.exec(text.trim());
  return match ? { kind: match[1]!.toLowerCase() as MakeKind, request: match[2]!.trim() } : null;
}

const HOW: Record<MakeKind, string> = {
  document: "Create one document for it with the document tool, with a clear title, and write the content into it.",
  sheet: "Create one sheet for it with the sheet tool, with a clear title, and fill in the rows and formulas.",
  whiteboard: "Create one board for it with the whiteboard tool, with a clear title, and draw on it. If you have a whiteboard skill, follow it.",
};
const ASK: Record<MakeKind, string> = {
  document: "what the document should cover",
  sheet: "what the sheet should track",
  whiteboard: "what you should draw",
};

export function expandMakeTurnText(userText: string): string {
  const context = DATA_CONTEXT_BLOCK.exec(userText)?.[0] ?? "";
  const make = parseMakeCommand(userText.slice(context.length));
  return make ? context + makePrompt(make) : userText;
}

function makePrompt({ kind, request }: { kind: MakeKind; request: string }): string {
  return request
    ? `The person used /${kind} for this request: ${request}\n\n${HOW[kind]} If this chat already has one for this request, continue in it. Do the reading or research it needs first. The chat shows it as a card, so end with one or two short lines about it and don't repeat its content in your reply. If you don't have the ${kind} tool in this chat, say so and answer in the chat instead.`
    : `The person used /${kind} without a request. Ask them, in one short line, ${ASK[kind]}.`;
}

/** A message can ask for a document and name a skill to follow (`/document /weekly-report for Q3`): the skill's text goes
 * inside the command's request, so the command still leads. */
export function expandInsideCommand(text: string, expand: (request: string) => string): string {
  const context = DATA_CONTEXT_BLOCK.exec(text)?.[0] ?? "";
  const command = /^\s*\/(?:document|sheet|whiteboard|learn)\s+(?=\S)/i.exec(text.slice(context.length))?.[0];
  if (!command) return expand(text);
  const lead = context + command;
  return lead + expand(text.slice(lead.length));
}

/** A command added to a turn that already runs never passes the start of a turn, so it is written out here. */
export function expandSteeredCommand(text: string, { agents, learn = false }: { agents: boolean; learn?: boolean }): string {
  if (!agents) return text;
  return expandMakeTurnText(learn ? expandLearnTurnText(text) : text);
}
