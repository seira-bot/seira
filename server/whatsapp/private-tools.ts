import type { RuntimeEvent } from "../contracts.ts";

/**
 * Keeps the words of WhatsApp chats out of the records of Seira: the activity rows, the event log, the saved tool results
 * and the traces. A chat that goes to Keep private, or a message that disappears, must leave no copy there.
 *
 * Rules that this file keeps:
 * - A call of a WhatsApp tool keeps its name and how it ended, in every conversation. Its arguments and its answer go.
 * - In the conversation of a WhatsApp chat that is true for every tool, whatever the engine calls it.
 * - Only the name that the engine gives a call decides, not its arguments, so a bot cannot hide another call with them. In its
 *   own conversation a bot gets these tools only on an engine that reports exact names (`exactToolNames`).
 * - A call through `use_tool` whose target is not certain, for example in a cut preview, counts as private while the bot has these tools.
 */

/** The name with the prefix that an engine puts before it, and nothing else: the title of a shell call can be any text. */
const NAME = /^(?:mcp__agents__|agents__|agents_)?whatsapp_(?:reply|send|read|handoff)$/u;

/** The one tool that runs another one, when the tool list of a turn is short. */
const RUNS_ANOTHER = /^(?:mcp__agents__|agents__|agents_)?use_tool$/u;

/** A preview can hold a note in the place of the name. */
const IS_NAME = /^[\w.-]+$/u;

/** The tool that `use_tool` runs, or undefined when the input does not say it for certain. */
function targetOf(input: unknown): string | undefined {
  let value = input;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  const name = value !== null && typeof value === "object" ? (value as { name?: unknown }).name : undefined;
  return typeof name === "string" && IS_NAME.test(name.trim()) ? name.trim() : undefined;
}

/** `mounted`: the bot has the WhatsApp tools, so a call that does not say what it runs can be one of them. */
export function isWhatsAppTool(title: string | undefined, input?: unknown, mounted = false): boolean {
  if (title === undefined) return false;
  if (NAME.test(title.trim())) return true;
  if (!RUNS_ANOTHER.test(title.trim())) return false;
  const target = targetOf(input);
  return target === undefined ? mounted : NAME.test(target);
}

/** Calls that did not end. More than run at one time. */
const KEPT = 2_000;

export interface PrivateTools {
  /** The event as it may be kept. */
  clean(event: RuntimeEvent): RuntimeEvent;
  /** A result of this call must not be saved. */
  hides(threadId: string, itemId: string, name: unknown, input: unknown): boolean;
}

export function createPrivateTools(fenced: (threadId: string) => boolean, mounted: (threadId: string) => boolean): PrivateTools {
  const calls = new Set<string>();
  const keyOf = (threadId: string, itemId: string): string => `${threadId} ${itemId}`;
  const hidden = (threadId: string, itemId: string | undefined): boolean => (itemId !== undefined && calls.has(keyOf(threadId, itemId))) || fenced(threadId);

  return {
    clean(event) {
      if (event.type === "item.started" && event.itemType === "tool") {
        if (isWhatsAppTool(event.title, event.input, mounted(event.threadId))) {
          if (event.itemId !== undefined) {
            calls.add(keyOf(event.threadId, event.itemId));
            if (calls.size > KEPT) calls.delete(calls.values().next().value!);
          }
        } else if (!fenced(event.threadId)) return event;
        const { input: _input, summary: _summary, step: _step, raw: _raw, ...kept } = event;
        // A bridged call reads as the tool that it ran, and that name is in the arguments.
        const target = RUNS_ANOTHER.test(event.title?.trim() ?? "") ? targetOf(event.input) : undefined;
        const ran = target !== undefined && NAME.test(target) ? target : undefined;
        return ran === undefined ? kept : { ...kept, title: ran };
      }
      if (event.type === "item.completed" && event.itemType === "tool" && hidden(event.threadId, event.itemId)) {
        const { output: _output, raw: _raw, ...kept } = event;
        return kept;
      }
      if (event.type === "item.output" && hidden(event.threadId, event.itemId)) return { ...event, text: "", raw: undefined };
      return event;
    },
    hides: (threadId, itemId, name, input) => hidden(threadId, itemId) || isWhatsAppTool(typeof name === "string" ? name : undefined, input, mounted(threadId)),
  };
}
