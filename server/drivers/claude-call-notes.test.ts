import { describe, expect, it, vi } from "vitest";
import { claudeCallNotes, heldCallNotes, sendCallNote } from "./claude-call-notes.ts";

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

  it("answers unsupported when initialize gets no answer in time, then asks again for the next note", async () => {
    const { notes, frames } = harness(null, { timeoutMs: 20 });
    await expect(notes.send({ text: "a", saidAt })).resolves.toBe("unsupported");
    await expect(notes.send({ text: "b", saidAt })).resolves.toBe("unsupported");
    expect(frames.filter((f) => f.type === "control_request")).toHaveLength(2);
    expect(frames.filter((f) => f.type === "user")).toHaveLength(0);
    const first = frames[0].request_id;
    expect(notes.frame({ type: "control_response", response: { subtype: "success", request_id: first, response: { capabilities: ["voice_call_talk_line_v1"] } } })).toBe(true);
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

  it("holds the note and answers sent without a live session", async () => {
    const traced = vi.fn();
    const hold = vi.fn();
    expect(await sendCallNote(undefined, note, traced, hold)).toBe("sent");
    expect(await sendCallNote(session(async () => "sent", { closing: true }), note, traced, hold)).toBe("sent");
    expect(await sendCallNote(session(async () => "sent", { exitCode: 1 }), note, traced, hold)).toBe("sent");
    expect(hold).toHaveBeenCalledTimes(3);
    expect(traced).not.toHaveBeenCalled();
  });

  it("holds a note whose write failed and traces only the length of a sent note", async () => {
    const traced = vi.fn();
    const hold = vi.fn();
    expect(await sendCallNote(session(async () => "write-failed"), note, traced, hold)).toBe("sent");
    expect(hold).toHaveBeenCalledWith(note);
    hold.mockClear();
    expect(await sendCallNote(session(async () => "unsupported"), note, traced, hold)).toBe("unsupported");
    expect(traced).not.toHaveBeenCalled();
    expect(await sendCallNote(session(async () => "sent"), note, traced, hold)).toBe("sent");
    expect(traced).toHaveBeenCalledWith(note.text.length);
    expect(hold).not.toHaveBeenCalled();
  });
});

describe("heldCallNotes", () => {
  const at = (n: number) => ({ text: `n${n}`, saidAt });
  const texts = (frames: any[]) => frames.filter((f) => f.type === "user").map((f) => f.message.content[0].text);

  it("writes held notes in order after initialize and traces each", async () => {
    const { notes, frames } = harness(["voice_call_talk_line_v1"]);
    const held = heldCallNotes();
    const traced = vi.fn();
    held.hold("t", at(1));
    held.hold("t", at(2));
    await held.flush("t", notes, traced);
    expect(frames[0].type).toBe("control_request");
    expect(texts(frames)).toEqual(["n1", "n2"]);
    expect(traced.mock.calls).toEqual([[2], [2]]);
    await held.flush("t", notes, traced);
    expect(texts(frames)).toEqual(["n1", "n2"]);
  });

  it("writes nothing, not even initialize, when nothing is held", async () => {
    const { notes, write } = harness(["voice_call_talk_line_v1"]);
    await heldCallNotes().flush("t", notes, vi.fn());
    expect(write).not.toHaveBeenCalled();
  });

  it("drops the notes when the process lacks the capability", async () => {
    const { notes, frames } = harness(["other"]);
    const held = heldCallNotes();
    const traced = vi.fn();
    held.hold("t", at(1));
    held.hold("t", at(2));
    await held.flush("t", notes, traced);
    await held.flush("t", notes, traced);
    expect(texts(frames)).toEqual([]);
    expect(frames.filter((f) => f.type === "control_request")).toHaveLength(1);
    expect(traced).not.toHaveBeenCalled();
  });

  it("keeps the newest 5 notes of a thread", async () => {
    const { notes, frames } = harness(["voice_call_talk_line_v1"]);
    const held = heldCallNotes();
    for (let i = 1; i <= 7; i++) held.hold("t", at(i));
    await held.flush("t", notes, vi.fn());
    expect(texts(frames)).toEqual(["n3", "n4", "n5", "n6", "n7"]);
  });

  it("keeps the newest 100 threads", async () => {
    const { notes, frames } = harness(["voice_call_talk_line_v1"]);
    const held = heldCallNotes();
    for (let i = 0; i < 101; i++) held.hold(`t${i}`, at(i));
    await held.flush("t0", notes, vi.fn());
    expect(texts(frames)).toEqual([]);
    await held.flush("t1", notes, vi.fn());
    await held.flush("t100", notes, vi.fn());
    expect(texts(frames)).toEqual(["n1", "n100"]);
  });

  it("drops notes older than 24 hours", async () => {
    const { notes, frames } = harness(["voice_call_talk_line_v1"]);
    let clock = 1_000_000;
    const held = heldCallNotes(() => clock);
    held.hold("t", at(1));
    clock += 24 * 60 * 60 * 1000 - 1;
    held.hold("t", at(2));
    clock += 2;
    await held.flush("t", notes, vi.fn());
    expect(texts(frames)).toEqual(["n2"]);
  });

  it("lets a later message of the thread wait for the held notes that go before an earlier one", async () => {
    const { notes, frames } = harness(null);
    const held = heldCallNotes();
    const order: string[] = [];
    held.hold("t", at(1));
    const first = held.flush("t", notes, vi.fn()).then(() => order.push("prompt"));
    const steer = held.flush("t", notes, vi.fn()).then(() => order.push("steer"));
    const other = held.flush("u", notes, vi.fn()).then(() => order.push("other thread"));
    await other;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(order).toEqual(["other thread"]);
    notes.frame({ type: "control_response", response: { subtype: "success", request_id: frames[0].request_id, response: { capabilities: ["voice_call_talk_line_v1"] } } });
    await Promise.all([first, steer]);
    expect(order).toEqual(["other thread", "prompt", "steer"]);
    expect(texts(frames)).toEqual(["n1"]);
  });
});
