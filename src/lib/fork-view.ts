import { visibleMessages } from "@/state/snapshot-navigation";
import type { Message } from "@/state/store";

export interface ForkView {
  earlier: number;
  start: Message | null;
  after: Message[];
}

export function forkView(messages: Message[], activeLeafId: string | null, startId: string | undefined): ForkView {
  const path = visibleMessages({ messages, activeLeafId });
  const index = startId ? path.findIndex((message) => message.id === startId) : -1;
  if (index < 0) return { earlier: 0, start: null, after: messages };
  const folded = new Set(path.slice(0, index + 1).map((message) => message.id));
  return {
    earlier: path.slice(0, index).filter((message) => message.kind === "text").length,
    start: path[index]!,
    after: messages.filter((message) => !folded.has(message.id)),
  };
}
