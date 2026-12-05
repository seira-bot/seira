import { describe, expect, it, vi } from "vitest";
import { claudeCallNotes, sendCallNote } from "./claude-call-notes.ts";

const saidAt = "2026-12-05T10:00:00.000Z";

function harness(capabilities: string[] | null, options?: { timeoutMs?: number }) {
  const frames: any[] = [];
  let notes!: ReturnType<typeof claudeCallNotes>;
  const write = vi.fn(async (frame: any) => {
    frames.push(frame);
    if (frame.type === "control_request" && capabilities) {
      queueMicrotask(() => notes.frame({ type: "control_response", response: { subtype: "success", request_id: frame.request_id, response: { capabilities } } }));
    }
    return true;
  });
  notes = claudeCallNotes(write, options);
  return { notes, frames, write };
}

describe("claudeCallNotes", () => {
  it("writes the exact note frame once the CLI lists the capability", async () => {
    const { notes, frames } = harness(["voice_call_talk_line_v1"]);
    await expect(notes.send({ text: "Voice: hello", saidAt })).resolves.toBe("sent");
    expect(frames[0]).toMatchObject({ type: "control_request", request: { subtype: "initialize" } });
    expect(frames).toHaveLength(2);
    const note = frames[1];
    expect(note).toEqual({
      type: "user", message: { role: "user", content: [{ type: "text", text: "Voice: hello" }] }, parent_tool_use_id: null, session_id: "",
      uuid: expect.stringMatching(/^[0-9a-f-]{36}$/), isSynthetic: true, shouldQuery: false, text_not_typed: true, origin: { kind: "voice-call", saidAt },
    });
    expect(note).not.toHaveProperty("priority");
  });

  it("writes no note when the capability is missing", async () => {
    const { notes, frames } = harness(["other"]);
    await expect(notes.send({ text: "Voice: hello", saidAt })).resolves.toBe("unsupported");
    expect(frames.filter((f) => f.type === "user")).toHaveLength(0);
  });

  it("answers unsupported when initialize gets no answer in time, and stays unsupported", async () => {
    const { notes, frames } = harness(null, { timeoutMs: 20 });
    await expect(notes.send({ text: "a", saidAt })).resolves.toBe("unsupported");
    await expect(notes.send({ text: "b", saidAt })).resolves.toBe("unsupported");
    expect(frames.filter((f) => f.type === "control_request")).toHaveLength(1);
    expect(frames.filter((f) => f.type === "user")).toHaveLength(0);
  });

  it("sends initialize only once for two notes", async () => {
    const { notes, frames } = harness(["voice_call_talk_line_v1"]);
    await notes.send({ text: "a", saidAt });
    await notes.send({ text: "b", saidAt });
    expect(frames.filter((f) => f.type === "control_request")).toHaveLength(1);
    expect(frames.filter((f) => f.type === "user")).toHaveLength(2);
    expect(frames[1].uuid).not.toBe(frames[2].uuid);
  });

  it("settles a pending initialize as unsupported on close", async () => {
    const { notes } = harness(null, { timeoutMs: 60_000 });
    const sent = notes.send({ text: "a", saidAt });
    notes.close();
    await expect(sent).resolves.toBe("unsupported");
  });

  it("answers write-failed when the note cannot be written", async () => {
    let notes!: ReturnType<typeof claudeCallNotes>;
    notes = claudeCallNotes(async (frame: any) => {
      if (frame.type === "control_request") {
        queueMicrotask(() => notes.frame({ type: "control_response", response: { subtype: "success", request_id: frame.request_id, response: { capabilities: ["voice_call_talk_line_v1"] } } }));
        return true;
      }
      return false;
    });
    await expect(notes.send({ text: "a", saidAt })).resolves.toBe("write-failed");
  });

  it("consumes the frames that belong to a note and nothing else", async () => {
    const { notes, frames } = harness(["voice_call_talk_line_v1"]);
    await notes.send({ text: "a", saidAt });
    const uuid = frames[1].uuid;
    expect(notes.frame({ type: "control_response", response: { subtype: "success", request_id: "call-notes-init-late" } })).toBe(true);
    expect(notes.frame({ type: "control_response", response: { subtype: "success", request_id: "other-1" } })).toBe(false);
    expect(notes.frame({ type: "command_lifecycle", command_uuid: uuid, state: "queued" })).toBe(true);
    expect(notes.frame({ type: "user", isReplay: true, uuid, origin: { kind: "voice-call" } })).toBe(true);
    expect(notes.frame({ type: "result", subtype: "success", result: "", origin: { kind: "voice-call" } })).toBe(true);
    expect(notes.frame({ type: "command_lifecycle", command_uuid: uuid, state: "completed" })).toBe(true);
    expect(notes.frame({ type: "command_lifecycle", command_uuid: uuid, state: "queued" })).toBe(false);
    expect(notes.frame({ type: "command_lifecycle", command_uuid: "someone-else", state: "queued" })).toBe(false);
    expect(notes.frame({ type: "result", subtype: "success", result: "done" })).toBe(false);
    expect(notes.frame({ type: "result", subtype: "success", result: "", origin: { kind: "task-notification" } })).toBe(false);
    expect(notes.frame({ type: "user", isReplay: true, origin: { kind: "human" } })).toBe(false);
    expect(notes.frame({ type: "assistant" })).toBe(false);
  });
});

describe("sendCallNote", () => {
  const note = { text: "Voice: hi", saidAt };
  const session = (send: () => Promise<string>, extra: { closing?: boolean; exitCode?: number | null } = {}) =>
    ({ closing: extra.closing ?? false, child: { exitCode: extra.exitCode ?? null }, notes: { send } }) as never;

  it("answers no-session without a live session and traces nothing", async () => {
    const traced = vi.fn();
    expect(await sendCallNote(undefined, note, traced)).toBe("no-session");
    expect(await sendCallNote(session(async () => "sent", { closing: true }), note, traced)).toBe("no-session");
    expect(await sendCallNote(session(async () => "sent", { exitCode: 1 }), note, traced)).toBe("no-session");
    expect(traced).not.toHaveBeenCalled();
  });

  it("maps a failed write to no-session and traces only the length of a sent note", async () => {
    const traced = vi.fn();
    expect(await sendCallNote(session(async () => "write-failed"), note, traced)).toBe("no-session");
    expect(await sendCallNote(session(async () => "unsupported"), note, traced)).toBe("unsupported");
    expect(traced).not.toHaveBeenCalled();
    expect(await sendCallNote(session(async () => "sent"), note, traced)).toBe("sent");
    expect(traced).toHaveBeenCalledWith(note.text.length);
  });
});
