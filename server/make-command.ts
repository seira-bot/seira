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
  const make = parseMakeCommand(userText);
  if (!make) return userText;
  const { kind, request } = make;
  return request
    ? `The person used /${kind} for this request: ${request}\n\n${HOW[kind]} If this chat already has one for this request, continue in it. Do the reading or research it needs first. The chat shows it as a card, so end with one or two short lines about it and don't repeat its content in your reply. If you don't have the ${kind} tool in this chat, say so and answer in the chat instead.`
    : `The person used /${kind} without a request. Ask them, in one short line, ${ASK[kind]}.`;
}
