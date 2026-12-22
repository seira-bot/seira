// Security invariant: a bot spends a saved reset by itself only for a message the owner or an admin wrote, in a conversation
// nobody else opened or wrote in. Where other people reach the server each writer must be known: a line that names no
// sender counts only with the owner proof its send carried, so an unknown writer is never the owner.
import type { ResolvedSender } from "../../shared/wire.ts";

interface Line { id: string; role: string; peerAsk?: unknown; webhookPost?: unknown; sender?: Pick<ResolvedSender, "id"> }

export interface OwnersOwnWorkDeps {
  /** Nobody but the owner reaches this server. */
  alone(): boolean;
  /** The server runs under the desktop app, where the owner's own lines name no sender. */
  desktop: boolean;
  /** Each person with a live sign-in that has the admin scope. */
  admins(): ReadonlySet<string>;
  starter(threadId: string): string | undefined;
  messages(threadId: string): readonly Line[];
  request(threadId: string): { messageId?: string; ownerLine?: true } | undefined;
}

export function createOwnersOwnWork(deps: OwnersOwnWorkDeps) {
  return (threadId: string, messageId: string): boolean => {
    if (deps.alone()) return true;
    const admins = deps.admins(), starter = deps.starter(threadId);
    if (starter !== undefined && !admins.has(starter)) return false;
    const written = deps.messages(threadId).filter((line) => line.role === "user" && !line.peerAsk);
    const request = deps.request(threadId);
    const proven = (line: Line) => line.id === messageId ? request?.messageId === messageId && request.ownerLine === true : deps.desktop;
    return written.some((line) => line.id === messageId)
      && written.every((line) => !line.webhookPost && (line.sender ? admins.has(line.sender.id ?? "") : proven(line)));
  };
}
