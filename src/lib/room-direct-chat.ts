import type { Message } from "@/state/store";
import { splitTranscriptCitations } from "./citations";
import { splitTranscriptAttachments } from "./composer-attachments";
import type { SessionState } from "./session";

/** Marks of a user line that its sender did not type as a request: a bot's, a script's, an automation's or a tapped one. */
const NOT_TYPED = ["via", "automation", "automated", "relay", "relayed", "peerAsk", "aside", "fromTodo", "reaction"];

/** Security: the viewer sends the draft as their own words, so a line counts as theirs only when that is certain. A
 * signed-in viewer needs their own key on it. A line that names nobody was written on the computer itself, but so are a
 * routine's goal and a calendar call, so only an ordinary one counts, and only for the viewer at that computer. */
function typedBy(viewer: SessionState | null, line: Message): boolean {
  if (NOT_TYPED.some((mark) => (line as unknown as Record<string, unknown>)[mark] !== undefined)) return false;
  if (line.sender) return viewer?.kind === "session" && Boolean(viewer.speaker) && line.sender.id === viewer.speaker;
  return viewer?.kind === "loopback" && viewer.trust === undefined && line.channelMode !== "goal" && !line.sendId?.startsWith("calendar_");
}

/** The request a room reply answers, when this viewer typed it; "" otherwise. `botName` is dropped from its front. */
export function ownRequestBefore(transcript: readonly Message[], reply: Message, viewer: SessionState | null, botName: string): string {
  const root = reply.threadRootId;
  const at = transcript.findIndex((message) => message.id === reply.id);
  const asked = transcript.slice(0, Math.max(at, 0)).findLast((message) =>
    message.role === "user" && message.kind === "text" && (root ? message.threadRootId === root || message.id === root : !message.threadRootId));
  if (!asked?.text || !typedBy(viewer, asked)) return "";
  const request = splitTranscriptAttachments(splitTranscriptCitations(asked.text).display).display.trim();
  const mention = `@${botName}`;
  const calls = request.toLowerCase().startsWith(mention.toLowerCase()) && !/^[\p{L}\p{N}_-]/u.test(request.slice(mention.length));
  return calls ? request.slice(mention.length).replace(/^[\s,:]+/, "") : request;
}
