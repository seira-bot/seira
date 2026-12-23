import type { Message } from "@/state/store";
import { splitTranscriptCitations } from "./citations";
import { splitTranscriptAttachments } from "./composer-attachments";

/** The request a room reply answers, when this viewer typed it; "" otherwise. Security: another person's words, a bot's
 * and an automation's never go into the viewer's direct chat, where the viewer would send them as their own. */
export function ownRequestBefore(transcript: readonly Message[], reply: Message, viewer: string | null, botName = ""): string {
  const root = reply.threadRootId;
  const at = transcript.findIndex((message) => message.id === reply.id);
  const asked = transcript.slice(0, Math.max(at, 0)).findLast((message) =>
    message.role === "user" && message.kind === "text" && (root ? message.threadRootId === root || message.id === root : !message.threadRootId));
  if (!asked?.text || asked.via || asked.automation || asked.relay) return "";
  if (asked.sender && asked.sender.id !== viewer) return "";
  const request = splitTranscriptAttachments(splitTranscriptCitations(asked.text).display).display.trim();
  const mention = `@${botName}`;
  const calls = botName && request.toLowerCase().startsWith(mention.toLowerCase()) && !/^[\p{L}\p{N}_-]/u.test(request.slice(mention.length));
  return calls ? request.slice(mention.length).replace(/^[\s,:]+/, "") : request;
}
