import type { RuntimeEvent } from "../contracts.ts";

/**
 * Keeps the words of WhatsApp chats out of the records of Seira: the activity rows, the event log, the saved tool results
 * and the traces. A chat that goes to Keep private, or a message that disappears, must leave no copy there.
 *
 * Rules that this file keeps:
 * - A call of a WhatsApp tool keeps its name and how it ended, in every conversation. Its arguments and its answer go.
 * - In the conversation of a WhatsApp chat that is true for every tool, whatever the engine calls it.
 * - Only the name that the engine gives a call decides, not its arguments, so a bot cannot hide another call with them.
 */

const NAME = /(?:^|[^a-z0-9])whatsapp_(?:reply|send|read|handoff)$/u;

/** The one tool that runs another one, when the tool list of a turn is short. */
const RUNS_ANOTHER = /(?:^|[^a-z0-9])use_tool$/u;

const namedIn = (input: unknown): boolean => {
  let value = input;
  if (typeof value === "string") {
    // A preview can be cut, so it does not always parse.
    const start = /"name"\s*:\s*"([^"]*)"/u.exec(value)?.[1];
    return start !== undefined && NAME.test(start);
  }
  if (value === null || typeof value !== "object") return false;
  value = (value as { name?: unknown }).name;
  return typeof value === "string" && NAME.test(value);
};

export const isWhatsAppTool = (title: string | undefined, input?: unknown): boolean =>
  title !== undefined && (NAME.test(title.trim()) || (RUNS_ANOTHER.test(title.trim()) && namedIn(input)));

/** Calls that did not end. More than run at one time. */
const KEPT = 2_000;

export interface PrivateTools {
  /** The event as it may be kept. */
  clean(event: RuntimeEvent): RuntimeEvent;
  /** A result of this call must not be saved. */
  hides(threadId: string, itemId: string, name: unknown, input: unknown): boolean;
}

export function createPrivateTools(fenced: (threadId: string) => boolean): PrivateTools {
  const calls = new Set<string>();
  const keyOf = (threadId: string, itemId: string): string => `${threadId} ${itemId}`;
  const hidden = (threadId: string, itemId: string | undefined): boolean => (itemId !== undefined && calls.has(keyOf(threadId, itemId))) || fenced(threadId);

  return {
    clean(event) {
      if (event.type === "item.started" && event.itemType === "tool") {
        if (isWhatsAppTool(event.title, event.input)) {
          if (event.itemId !== undefined) {
            calls.add(keyOf(event.threadId, event.itemId));
            if (calls.size > KEPT) calls.delete(calls.values().next().value!);
          }
        } else if (!fenced(event.threadId)) return event;
        const { input: _input, summary: _summary, step: _step, raw: _raw, ...kept } = event;
        // A bridged call reads as the tool that it ran, and that name is in the arguments.
        const ran = RUNS_ANOTHER.test(event.title?.trim() ?? "") ? /whatsapp_(?:reply|send|read|handoff)/u.exec(typeof event.input === "string" ? event.input : "")?.[0] : undefined;
        return ran === undefined ? kept : { ...kept, title: ran };
      }
      if (event.type === "item.completed" && event.itemType === "tool" && hidden(event.threadId, event.itemId)) {
        const { output: _output, raw: _raw, ...kept } = event;
        return kept;
      }
      if (event.type === "item.output" && hidden(event.threadId, event.itemId)) return { ...event, text: "", raw: undefined };
      return event;
    },
    hides: (threadId, itemId, name, input) => hidden(threadId, itemId) || isWhatsAppTool(typeof name === "string" ? name : undefined, input),
  };
}
