import { describe, expect, it } from "vitest";
import { CallTalk, NOTE_MAX_CHARS } from "./live-call-notes.ts";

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
