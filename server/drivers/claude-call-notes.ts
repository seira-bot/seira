// Claude Code (seen in 2.1.329 to 2.1.332) takes a stdin user message with origin.kind "voice-call" as a note about a call: it starts no
// turn, but the CLI still answers it with command_lifecycle frames, a replayed user frame and an empty `result`. It accepts the
// message only when the answer to an `initialize` control request lists the capability below.
import { randomUUID } from "node:crypto";
import type { CallNote, CallNoteResult } from "../contracts.ts";

const INIT_PREFIX = "call-notes-init-";
const CAPABILITY = "voice_call_talk_line_v1";
const isNote = (o: any) => o?.origin?.kind === "voice-call";

/** `write` settles true once the frame reached the CLI's stdin, false when it could not be sent. */
export function claudeCallNotes(write: (frame: unknown) => Promise<boolean>, options: { timeoutMs?: number } = {}) {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const sent = new Set<string>();
  let capable: Promise<boolean> | null = null;
  let settleInit: ((capable: boolean) => void) | null = null;
  let initId = "";
  return {
    /** Consumes every frame that belongs to a note or to its handshake, so the driver neither reads nor logs it. */
    frame(o: any): boolean {
      if (o?.type === "control_response") {
        const id = o.response?.request_id;
        if (typeof id !== "string" || !id.startsWith(INIT_PREFIX)) return false;
        if (id === initId && settleInit) {
          const caps = o.response.response?.capabilities;
          settleInit(o.response.subtype === "success" && Array.isArray(caps) && caps.includes(CAPABILITY));
        }
        return true;
      }
      if (o?.type === "user") return o.isReplay === true && isNote(o);
      if (o?.type === "result") return isNote(o);
      if (o?.type === "command_lifecycle") {
        const id = o.command_uuid;
        if (typeof id !== "string" || !sent.has(id)) return false;
        if (o.state === "completed") sent.delete(id);
        return true;
      }
      return false;
    },
    async send(note: CallNote): Promise<CallNoteResult | "write-failed"> {
      if (!capable) {
        capable = new Promise<boolean>((resolve) => {
          initId = `${INIT_PREFIX}${randomUUID()}`;
          const timer = setTimeout(() => settle(false), timeoutMs);
          const settle = (value: boolean) => { clearTimeout(timer); settleInit = null; resolve(value); };
          settleInit = settle;
          void write({ type: "control_request", request_id: initId, request: { subtype: "initialize" } }).then((delivered) => { if (!delivered) settle(false); });
        });
      }
      if (!(await capable)) return "unsupported";
      const uuid = randomUUID();
      sent.add(uuid);
      const delivered = await write({
        type: "user", message: { role: "user", content: [{ type: "text", text: note.text }] }, parent_tool_use_id: null, session_id: "",
        uuid, isSynthetic: true, shouldQuery: false, text_not_typed: true, origin: { kind: "voice-call", saidAt: note.saidAt },
      });
      if (!delivered) { sent.delete(uuid); return "write-failed"; }
      return "sent";
    },
    close(): void {
      settleInit?.(false);
    },
  };
}

export async function sendCallNote(
  session: { closing: boolean; child: { exitCode: number | null }; notes: ReturnType<typeof claudeCallNotes> } | undefined,
  note: CallNote,
  traced: (chars: number) => void,
): Promise<CallNoteResult> {
  if (!session || session.closing || session.child.exitCode !== null) return "no-session";
  const result = await session.notes.send(note);
  if (result === "write-failed") return "no-session";
  if (result === "sent") traced(note.text.length);
  return result;
}
