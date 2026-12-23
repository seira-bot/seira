import type { CaptureTurn } from "./memory-capture.ts";
import type { Message } from "./store.ts";
import { extractTurnImages } from "./turn-images.ts";

type KeptOut = Pick<Message, "memoryUpkeep">;

/** Sends being accepted now that ask memory upkeep to leave their turn alone, by thread and send id. */
const keptOutSends = new Set<string>();
const sendKey = (threadId: string, sendId: string) => `${threadId}\n${sendId}`;

export function keepSendOutOfUpkeep(threadId: string, sendId: string): void {
  keptOutSends.add(sendKey(threadId, sendId));
}

/** The field for the line, or the queued line, this send becomes. The mark is used up, so no other line can carry it. */
export function takeKeptOut(threadId: string, sendId: string | undefined): KeptOut {
  return sendId !== undefined && keptOutSends.delete(sendKey(threadId, sendId)) ? { memoryUpkeep: false } : {};
}

export function keptOutField(line: KeptOut | undefined): KeptOut {
  return line?.memoryUpkeep === false ? { memoryUpkeep: false } : {};
}

/** The person's line a reply is read with. A turn that a kept-out line started counts only for a line steered into it. */
function askedLine(lines: readonly Message[], requestId: string | undefined): Message | undefined {
  const reads = (line: Message) => line.memoryUpkeep !== false;
  const last = lines.at(-1);
  const startAt = lines.findIndex((line) => line.id === requestId);
  if (startAt >= 0 && !reads(lines[startAt]!)) {
    const joined = lines.slice(startAt + 1);
    return joined.every((line) => line.steered) ? joined.findLast(reads) : undefined;
  }
  if (!last || reads(last)) return last;
  return startAt >= 0 ? lines.slice(startAt).findLast(reads) : undefined;
}

/** What memory upkeep reads of one finished turn in a 1:1 chat, or null when it must not read it. */
export function chatCaptureTurn(path: readonly Message[], turnId: string): CaptureTurn | null {
  const replyAt = path.findLastIndex((message) => message.role === "bot" && message.kind === "text" && message.turnId === turnId);
  if (replyAt < 0) return null;
  const reply = path[replyAt]!;
  const asked = askedLine(path.slice(0, replyAt).filter((message) => message.role === "user" && message.kind === "text"), reply.requestMessageId);
  if (!asked || asked.peerAsk) return null;
  return { person: extractTurnImages(asked.text ?? "").text, bot: reply.text ?? "", owner: !asked.sender, turnId };
}
