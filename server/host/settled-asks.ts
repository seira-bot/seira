// A notification that asks the person for something stops counting as unread once nothing waits on it, however that came
// about: answered on any surface, stopped, timed out, or its conversation in the Trash or deleted. It follows the card
// rows, like person-waits.ts.
import type { NotifyKind } from "../../shared/notification.ts";
import { liveCardKind } from "../../shared/live-approval.ts";
import { personWait } from "../../shared/person-wait.ts";
import type { Message, Store } from "../store.ts";

const ASKS: ReadonlySet<NotifyKind> = new Set(["approval", "question", "sign-in", "secret"]);

/** One unread notification and the card it is about, in the conversation that holds the card. */
export interface UnreadAsk {
  id: string;
  kind: string;
  /** The conversation the notification opens; a routine's can differ from the one that asked. */
  threadId: string;
  forPerson?: string;
  askThreadId: string;
  requestId: string;
}

export interface SettledAsksDeps {
  store: Pick<Store, "messagesFor" | "onChange">;
  unread(): readonly UnreadAsk[];
  /** For everyone: a settled ask waits on nobody. */
  markRead(ids: readonly string[]): void;
  broadcast(payload: Record<string, unknown>, options?: { person?: string }): void;
}

const holdsAsk = (message: Message): boolean => Boolean(message.card?.requestId || message.secret || message.signIn || message.connector);
const names = (message: Message, requestId: string): boolean => message.card?.requestId === requestId || message.id === requestId;
/** An inbox's copy of a card counts as the card, which `personWait` leaves out. Turn on is no answer until the computer is
 * on: when it fails, the card asks again. */
export const asksPerson = (message: Message): boolean => {
  const { card } = message;
  return card ? liveCardKind(card) !== null || (card.computerAsk?.state === "turning-on" && !card.dismissed) : personWait(message) !== null;
};

export function createSettledAsks(deps: SettledAsksDeps) {
  const { store } = deps;

  function settled(ask: UnreadAsk): boolean {
    const rows = store.messagesFor(ask.askThreadId);
    if (!rows.length) return true;
    const about = rows.filter((message) => names(message, ask.requestId));
    // A request with no card here is not known to be over.
    return about.length > 0 && !about.some(asksPerson);
  }

  function read(over: readonly UnreadAsk[]): void {
    if (!over.length) return;
    deps.markRead(over.map((ask) => ask.id));
    const frames = new Map<string, { threadId: string; person?: string; ids: string[] }>();
    for (const { id, threadId, forPerson } of over) {
      const key = JSON.stringify([threadId, forPerson]);
      const frame = frames.get(key) ?? { threadId, ...(forPerson ? { person: forPerson } : {}), ids: [] };
      frame.ids.push(id);
      frames.set(key, frame);
    }
    for (const { threadId, person, ids } of frames.values()) {
      const payload = { kind: "notifications.read", threadId, ids };
      if (person) deps.broadcast(payload, { person });
      else deps.broadcast(payload);
    }
  }

  const asks = (): UnreadAsk[] => deps.unread().filter((ask) => ASKS.has(ask.kind as NotifyKind));

  store.onChange((change) => {
    if (change.type === "message.patch") {
      const { message, threadId } = change;
      if (holdsAsk(message) && !asksPerson(message)) read(asks().filter((ask) => ask.askThreadId === threadId && names(message, ask.requestId) && settled(ask)));
    } else if (change.type === "thread.trashed" || change.type === "thread.deleted") {
      read(asks().filter((ask) => ask.askThreadId === change.threadId));
    }
  });

  return {
    /** What settled while nothing followed it: before this server had this rule, or while it was off. A
     * start never fails for it. */
    boot(): void {
      try {
        read(asks().filter(settled));
      } catch (error) {
        console.error("[notify] could not read the notifications of settled asks:", error);
      }
    },
  };
}
