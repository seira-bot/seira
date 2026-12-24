import type { WhatsAppCaller } from "./agent-tools.ts";

/** The WhatsApp tools that a turn lists. `handles`: the bot handles a number. The server still decides on every call. */
export function whatsappToolset({ fenced, handles, room, exactNames }: Pick<TurnFacts, "fenced" | "room" | "exactNames"> & { handles: boolean }): "chat" | "holder" | undefined {
  if (fenced) return "chat";
  return handles && !room && exactNames ? "holder" : undefined;
}

/** What the server knows about the turn that a tool call came from. */
export type TurnFacts = {
  bot: string;
  thread: string;
  generation: string;
  /** Hand-offs between the person and this turn. */
  depth: number;
  /** The conversation is that of one WhatsApp chat. */
  fenced: boolean;
  room: boolean;
  /** The engine reports every tool call by its exact name (`exactToolNames`), so the words of these tools stay out of the records. */
  exactNames: boolean;
  /** Someone outside, or a guest, drives the conversation or the turn. */
  outside: boolean;
  /** The request that the conversation works on now. */
  request?: { kind?: string; generation: string; typedLine?: true; origin?: { kind: string } };
  active(): boolean;
};

/**
 * Security: the chats that a bot handles open only for what a person typed in the bot's own conversation. Each part must
 * say so. A routine, a webhook, a teammate, a continuation and a request that is not known all count as a no, because the
 * words that started them can come from anyone.
 */
export function whatsappCaller(turn: TurnFacts): WhatsAppCaller {
  const { request } = turn;
  return {
    bot: turn.bot,
    thread: turn.thread,
    turn: `${turn.thread} ${turn.generation}`,
    fenced: turn.fenced,
    person: !turn.fenced && !turn.room && turn.exactNames && !turn.outside && turn.depth === 0 && request !== undefined && request.kind === "person" &&
      request.generation === turn.generation && request.typedLine === true && request.origin?.kind === "user",
    active: turn.active,
  };
}
