import { DRAIN_COALESCE_MAX_ITEMS } from "../admission.ts";
import { digestPromptLine } from "../digest.ts";
import { escapeNotes, peerProvenanceNote, webhookPostNote } from "../peer-provenance.ts";
import { lineNote } from "../provenance-label.ts";
import { peerName } from "../peer-roster.ts";
import { roomReactionNote } from "../reactions.ts";
import { speakerOf, transcriptText, type PersonName } from "../replies.ts";
import { roomTurnNarrationIds } from "../room-reply.ts";
import type { Message, Store } from "../store.ts";

export const GROUP_CONTEXT_MESSAGES = DRAIN_COALESCE_MAX_ITEMS;

export interface RoomLine {
  id: string;
  text: string;
}

export interface RoomWindow {
  text: string;
  lines: RoomLine[];
  order: string[];
  readable: string[];
  /** One line per thread that has replies, for a turn in the room itself. Empty for a thread turn and for a room with no threads. */
  threads: string;
}

/** What a turn answers: a thread (its root message) or the room itself. Without a scope, every line shows. */
export interface RoomScope {
  threadRootId?: string;
}

const SUMMARY_THREADS = 10;
const SUMMARY_EXCERPT = 100;
const THREAD_NOTE = "[Thread you answer in, oldest first. The messages above this note are the room up to the message that starts the thread. The messages below it are that message and the replies in the thread.]";
const THREADS_NOTE = "[Threads in this room, one line for each thread that has replies. The replies are not in the conversation above.]";

function excerpt(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > SUMMARY_EXCERPT ? `${flat.slice(0, SUMMARY_EXCERPT - 1)}…` : flat;
}

export function isRoomContextMessage(m: Pick<Message, "kind" | "text" | "digest" | "roomRequest">): boolean {
  return Boolean((m.kind === "text" && m.text) || (m.kind === "digest" && m.digest) || m.roomRequest?.phase === "result");
}

export interface RoomTranscriptDeps {
  store: Pick<Store, "messagesFor">;
  teammateReportContext(requestId: string, readerBotId?: string): string;
}

export function createRoomTranscript({ store, teammateReportContext }: RoomTranscriptDeps) {
  function window(
    threadId: string,
    userName: PersonName,
    textOverrides?: ReadonlyArray<{ messageId: string; text: string }>,
    readerBotId?: string,
    requested?: RoomScope,
  ): RoomWindow {
    const messages = store.messagesFor(threadId);
    const messagesById = new Map(messages.map((message) => [message.id, message]));
    const overrides = new Map(textOverrides?.map((override) => [override.messageId, override.text]));
    const narration = roomTurnNarrationIds(messages);
    const context = messages.filter(isRoomContextMessage);
    const readable = context.filter((m) => !narration.has(m.id));
    const root = requested?.threadRootId ? readable.find((m) => m.id === requested.threadRootId) : undefined;
    const scope = requested?.threadRootId && !root ? undefined : requested;
    const inThread = (m: Message) => m.id === root?.id || m.threadRootId === root?.id;
    const threaded = scope ? readable.filter((m) => m.threadRootId !== undefined) : [];
    const roomLines = scope ? readable.filter((m) => m.threadRootId === undefined) : readable;
    const threadLines = root ? readable.filter(inThread) : [];
    const roomBefore = root ? roomLines.filter((m) => readable.indexOf(m) < readable.indexOf(root)) : roomLines;
    const threadShown = threadLines.length > GROUP_CONTEXT_MESSAGES ? [root!, ...threadLines.slice(-(GROUP_CONTEXT_MESSAGES - 1))] : threadLines;
    const roomShown = roomBefore.slice(-(root ? Math.max(GROUP_CONTEXT_MESSAGES - threadShown.length, Math.floor(GROUP_CONTEXT_MESSAGES / 2)) : GROUP_CONTEXT_MESSAGES));
    const shown = [...roomShown, ...threadShown];
    const render = (m: Message): string => {
      if (m.kind === "digest" && m.digest) {
        return digestPromptLine(m.digest, m.from ? peerName(m.from.name) : "a bot");
      }
      if (m.roomRequest?.phase === "result") {
        return teammateReportContext(m.roomRequest.id, readerBotId);
      }
      const overridden = overrides.get(m.id);
      const rendered = overridden !== undefined ? { ...m, text: overridden } : m;
      const person = speakerOf(userName, m);
      const speaker = m.role === "user" ? person : m.from ? peerName(m.from.name) : "Bot";
      const body = escapeNotes(transcriptText(rendered, messagesById, userName));
      // An outside app chose these words: the bot it is shown as reads the note too, and one JSON string cannot start a line of its own.
      if (m.webhookPost && m.role === "bot") return `${webhookPostNote(m.from?.name ?? "Bot")}\n${speaker}: ${JSON.stringify(body)}`;
      const note = lineNote(m, { shared: false, name: () => person });
      if (note) return `${note}\n${speaker}: ${JSON.stringify(body)}${roomReactionNote(m, userName)}`;
      const line = `${speaker}: ${body}${roomReactionNote(m, userName)}`;
      if (!m.peerPost || !m.from || m.from.botId === readerBotId) return line;
      return `${peerProvenanceNote({ botName: m.from.name, delivery: "post_to_room", unattended: m.peerPost.unattended })}\n${line}`;
    };
    const texts = shown.map(render);
    const speakerName = (m: Message) => (m.role === "user" ? speakerOf(userName, m) : m.from ? peerName(m.from.name) : "Bot");
    const summaries = scope && !root ? [...new Set(threaded.map((m) => m.threadRootId!))].flatMap((rootId) => {
      const parent = readable.find((m) => m.id === rootId);
      const replies = threaded.filter((m) => m.threadRootId === rootId);
      const latest = replies.at(-1);
      if (!parent?.text || !latest?.text) return [];
      return [{ at: readable.indexOf(latest), line: `- ${JSON.stringify(escapeNotes(excerpt(parent.text)))} (${speakerName(parent)}): ${replies.length} ${replies.length === 1 ? "reply" : "replies"}, latest from ${speakerName(latest)}: ${JSON.stringify(escapeNotes(excerpt(latest.text)))}` }];
    }).sort((a, b) => a.at - b.at).slice(-SUMMARY_THREADS).map((entry) => entry.line) : [];
    const split = roomShown.length;
    return {
      text: root ? [...texts.slice(0, split), THREAD_NOTE, ...texts.slice(split)].join("\n") : texts.join("\n"),
      lines: shown.map((m, index) => ({ id: m.id, text: texts[index]! })),
      order: context.map((m) => m.id),
      readable: (scope ? readable.filter((m) => (root ? inThread(m) || roomBefore.includes(m) : m.threadRootId === undefined)) : readable).map((m) => m.id),
      threads: summaries.length ? [THREADS_NOTE, ...summaries].join("\n") : "",
    };
  }

  return { window };
}
