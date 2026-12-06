import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CallNotes, CallTalk, NOTE_MAX_CHARS, NOTE_WAIT_MS, type NoteResult } from "./live-call-notes.ts";

describe("CallTalk", () => {
  it("keeps spoken order and merges fragments of one speaker into one line", () => {
    const talk = new CallTalk();
    talk.heard("Hello ", 100);
    talk.heard("there", 200);
    talk.spoke("Hi, ", 300);
    talk.spoke("how can I help?", 400);
    talk.heard("Fix the bug", 500);
    expect(talk.take({ heard: true })?.text).toBe("Person: Hello there\nVoice: Hi, how can I help?\nPerson: Fix the bug");
  });

  it("ignores empty text and uses the last known time for a bad time", () => {
    const talk = new CallTalk();
    talk.heard("   ", 100);
    expect(talk.take({ heard: true })).toBeNull();
    talk.heard("a", 100);
    talk.spoke("b", Number.NaN);
    talk.heard("c", Number.NaN);
    talk.dropHeard(100);
    expect(talk.take({ heard: true })?.text).toBe("Voice: b");
  });

  it("drops the person's lines that began at or before the offset", () => {
    const talk = new CallTalk();
    talk.heard("old request", 100);
    talk.spoke("on it", 200);
    talk.heard("later words", 3_000);
    talk.dropHeard(1_500);
    expect(talk.take({ heard: true })?.text).toBe("Voice: on it\nPerson: later words");
  });

  it("keeps the space of a fragment that holds only a space", () => {
    const talk = new CallTalk();
    talk.spoke("Hello", 10);
    talk.spoke(" ", 20);
    talk.spoke("there", 30);
    expect(talk.take({ heard: false })?.text).toBe("Voice: Hello there");
  });

  it("keeps the person's words heard after the offset in the same line", () => {
    const talk = new CallTalk();
    talk.heard("do this ", 100);
    talk.heard("and then that", 4_000);
    talk.dropHeard(1_500);
    expect(talk.take({ heard: true })?.text).toBe("Person: and then that");
  });

  it("drops all the person's lines", () => {
    const talk = new CallTalk();
    talk.heard("yes", 100);
    talk.spoke("ok", 200);
    talk.dropAllHeard();
    expect(talk.take({ heard: true })?.text).toBe("Voice: ok");
  });

  it("leaves the person's lines out when heard is false", () => {
    const talk = new CallTalk();
    talk.heard("secret request", 100);
    talk.spoke("sure", 200);
    expect(talk.take({ heard: false })?.text).toBe("Voice: sure");
  });

  it("returns null when there is nothing to send", () => {
    const talk = new CallTalk();
    talk.heard("only person", 100);
    expect(talk.take({ heard: false })).toBeNull();
  });

  it("keeps a note to the limit by dropping the oldest lines first", () => {
    const talk = new CallTalk();
    for (let i = 0; i < 100; i++) {
      talk.spoke(`line-${i} ${"x".repeat(90)}`, i * 10);
      talk.heard(`p${i}`, i * 10 + 5);
    }
    const note = talk.take({ heard: true })!;
    expect(note.text.length).toBeLessThanOrEqual(NOTE_MAX_CHARS);
    expect(note.text).toContain("line-99");
    expect(note.text).not.toContain("line-0 ");
    expect(note.text.startsWith("Voice: ") || note.text.startsWith("Person: ")).toBe(true);
  });

  it("keeps the last characters of a single line that is too long", () => {
    const talk = new CallTalk();
    talk.spoke(`${"a".repeat(5_000)}END`, 10);
    const note = talk.take({ heard: false })!;
    expect(note.text).toHaveLength(NOTE_MAX_CHARS);
    expect(note.text.endsWith("END")).toBe(true);
  });

  it("commit removes the taken lines and keeps lines added after take", () => {
    const talk = new CallTalk();
    talk.spoke("first", 10);
    const note = talk.take({ heard: false })!;
    talk.spoke("second", 20);
    talk.heard("third", 30);
    note.commit();
    expect(talk.take({ heard: true })?.text).toBe("Voice: second\nPerson: third");
    const again = new CallTalk();
    again.spoke("first", 10);
    const kept = again.take({ heard: false })!;
    again.spoke("second", 20);
    kept.commit();
    expect(again.take({ heard: false })?.text).toBe("Voice: second");
  });

  it("keeps the lines when the note is not committed, and clear empties them", () => {
    const talk = new CallTalk();
    talk.spoke("keep me", 10);
    talk.take({ heard: false });
    expect(talk.take({ heard: false })?.text).toBe("Voice: keep me");
    talk.clear();
    expect(talk.take({ heard: true })).toBeNull();
  });
});

describe("CallTalk.has", () => {
  it("is true only when take would return a line", () => {
    const talk = new CallTalk();
    expect(talk.has(true)).toBe(false);
    talk.heard("hi", 1);
    expect(talk.has(true)).toBe(true);
    expect(talk.has(false)).toBe(false);
    talk.spoke("hello", 2);
    expect(talk.has(false)).toBe(true);
  });
});

describe("CallNotes", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("marks passed once a note is sent and takes the line", async () => {
    const send = vi.fn(async (_text: string): Promise<NoteResult> => "sent");
    const notes = new CallNotes(send, () => true);
    notes.talk.spoke("Sure.", 1);
    await notes.beforeRequest();
    expect(send).toHaveBeenCalledWith("Voice: Sure.");
    expect(notes.passed).toBe(true);
    expect(notes.talk.has(true)).toBe(false);
  });

  it("stops after unsupported and keeps passed false", async () => {
    const send = vi.fn(async (_text: string): Promise<NoteResult> => "unsupported");
    const notes = new CallNotes(send, () => true);
    notes.talk.spoke("one", 1);
    await notes.beforeRequest();
    notes.talk.spoke("two", 2);
    await notes.beforeRequest();
    expect(send).toHaveBeenCalledTimes(1);
    expect(notes.passed).toBe(false);
    expect(notes.final()).toBeNull();
  });

  it("keeps the line on no-session and on a thrown error", async () => {
    const results: Array<() => Promise<NoteResult>> = [async () => "no-session", async () => { throw new Error("x"); }];
    const send = vi.fn(async (_text: string) => results.shift()!());
    const notes = new CallNotes(send, () => true);
    notes.talk.spoke("one", 1);
    await notes.beforeRequest();
    await notes.beforeRequest();
    expect(notes.talk.has(false)).toBe(true);
    expect(notes.passed).toBe(false);
  });

  it("sends nothing when not allowed or without a sender", async () => {
    const send = vi.fn(async (_text: string): Promise<NoteResult> => "sent");
    const denied = new CallNotes(send, () => false);
    denied.talk.spoke("one", 1);
    await denied.beforeRequest();
    expect(send).not.toHaveBeenCalled();
    const none = new CallNotes(null, () => true);
    none.talk.spoke("one", 1);
    await none.beforeRequest();
    expect(none.final()).toBeNull();
  });

  it("final is null with nothing to pass, true when settled, false when the wait ends first", async () => {
    const quiet = new CallNotes(async () => "sent", () => true);
    expect(quiet.final()).toBeNull();
    const fast = new CallNotes(async () => "sent", () => true);
    fast.talk.spoke("one", 1);
    await expect(fast.final()).resolves.toBe(true);
    const hung = new CallNotes(() => new Promise<NoteResult>(() => {}), () => true);
    hung.talk.spoke("one", 1);
    const settled = hung.final()!;
    await vi.advanceTimersByTimeAsync(NOTE_WAIT_MS);
    await expect(settled).resolves.toBe(false);
  });
});
