import { WaAgentError } from "./client.ts";
import type { WaAgentClient } from "./client.ts";
import { chunkText, toWhatsAppText } from "./outbound.ts";

export type ReplyPart<File> = { kind: "text"; text: string } | { kind: "file"; file: File };
export type PartOutcome = "delivered" | "uncertain" | "refused" | "retry" | "stop" | "cancelled";

const RETRY_BASE_S = 30;
const RETRY_MAX_S = 600;

/** The same list on every try, so a saved count of delivered parts stays valid. */
export function partsOf<File>(text: string, files: readonly File[]): ReplyPart<File>[] {
  return [
    ...chunkText(toWhatsAppText(text)).map((part): ReplyPart<File> => ({ kind: "text", text: part })),
    ...files.map((file): ReplyPart<File> => ({ kind: "file", file })),
  ];
}

export function retryDelayMs(tries: number): number {
  return Math.min(RETRY_MAX_S, RETRY_BASE_S * 2 ** Math.max(0, tries - 1)) * 1000;
}

/** Thrown by a guarded client when its entry may no longer talk to WhatsApp. */
export class DeliveryStopped extends Error {
  constructor() {
    super("WhatsApp delivery stopped");
  }
}

export function outcomeOf(error: unknown): PartOutcome {
  if (error instanceof DeliveryStopped) return "cancelled";
  if (!(error instanceof WaAgentError)) return error instanceof Error && error.name === "AbortError" ? "cancelled" : "retry";
  switch (error.kind) {
    case "uncertain": return "uncertain";
    case "bad_request":
    case "too_big": return "refused";
    case "not_creator":
    case "key_rejected": return "stop";
    default: return "retry";
  }
}

/**
 * Every call checks `usable` first and carries the entry's abort signal, so a halt ends work that is still waiting.
 * A poll carries the signal only: the poller owns its own stop.
 */
export function guardClient(base: WaAgentClient, signal: AbortSignal, usable: () => boolean): WaAgentClient {
  const sig = (other?: AbortSignal) => (other ? AbortSignal.any([other, signal]) : signal);
  const gate = (): void => {
    if (signal.aborted || !usable()) throw new DeliveryStopped();
  };
  return {
    pollUpdates: (input) => base.pollUpdates({ ...input, signal: sig(input.signal) }),
    sendMessage: (to, payload, other) => (gate(), base.sendMessage(to, payload, sig(other))),
    sendStatus: (id, typing, other) => (gate(), base.sendStatus(id, typing, sig(other))),
    uploadMedia: (file, other) => (gate(), base.uploadMedia(file, sig(other))),
    mediaInfo: (id, other) => (gate(), base.mediaInfo(id, sig(other))),
    downloadMedia: (url, max, other) => (gate(), base.downloadMedia(url, max, sig(other))),
    deleteMedia: (id, other) => (gate(), base.deleteMedia(id, sig(other))),
  };
}
