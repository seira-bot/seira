import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { type ChatStore, openChatStore } from "./chat-store.ts";
import type { WhatsAppAckResult, WhatsAppDriver, WhatsAppDriverEvent, WhatsAppEventToken, WhatsAppStoredOutcome } from "./driver.ts";
import { attachChatStore } from "./store-events.ts";

const person = "1555010001@s.whatsapp.net";
const token = (name: string) => name as WhatsAppEventToken;
const folders: string[] = [];
const stores: ChatStore[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const store of stores.splice(0)) {
    try {
      store.close();
    } catch {}
  }
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function setup(answers: WhatsAppAckResult[] = [], options: { fallback?: WhatsAppAckResult } = {}) {
  const lines: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), "seira-wa-events-"));
  folders.push(dir);
  const store = openChatStore({ dir: join(dir, "wa") });
  stores.push(store);
  let listener: ((event: WhatsAppDriverEvent) => void) | undefined;
  /** What the store held at the moment of each answer. */
  const answered: { token: string; outcome: WhatsAppStoredOutcome; rowsThen: number }[] = [];
  const driver = {
    onEvent(next: (event: WhatsAppDriverEvent) => void) {
      listener = next;
      return () => {
        listener = undefined;
      };
    },
    acknowledge(eventToken: WhatsAppEventToken, outcome: WhatsAppStoredOutcome): WhatsAppAckResult {
      let rowsThen = -1;
      try {
        rowsThen = store.messages("n1", person).length;
      } catch {}
      answered.push({ token: eventToken, outcome, rowsThen });
      return answers.shift() ?? options.fallback ?? "sent";
    },
  } as unknown as WhatsAppDriver;
  const progress: { numberId: string; progress: number; last: boolean }[] = [];
  const imported: { numberId: string; last: boolean }[] = [];
  const requested: { request: string; stored: boolean }[] = [];
  const detach = attachChatStore(driver, store, {
    onRequested: (_numberId, request, stored) => requested.push({ request, stored }),
    onImported: (numberId, last) => imported.push({ numberId, last }),
    log: (line) => lines.push(line),
    onHistoryProgress: (numberId, value, last) => progress.push({ numberId, progress: value, last }),
    yieldToLoop: async () => {},
  });
  const emit = (event: WhatsAppDriverEvent) => listener?.(event);
  return { store, answered, lines, progress, imported, requested, emit, detach, listening: () => listener !== undefined };
}

const message = { chat: person, id: "M1", sender: person, from_me: false, at: 1_700_000_000_000, kind: "text" as const, text: "hi" };
const live = (id = "M1") => ({ type: "msg" as const, number: "n1", eid: "e1", source: "live" as const, message: { ...message, id }, ackToken: token("t1") });

describe("the media file of a message that is deleted for everyone", () => {
  const sha256 = "a".repeat(64);
  const picture = (id: string) => ({ ...message, id, kind: "image" as const, media: { mime: "image/jpeg", size: 1, sha256, ref: "r" } });
  const erase = (id: string) => ({ ...message, id, text: undefined, change: "delete" as const });
  const say = (emit: (event: WhatsAppDriverEvent) => void, content: typeof message | ReturnType<typeof picture> | ReturnType<typeof erase>) =>
    emit({ type: "msg", number: "n1", eid: "e1", source: "live", message: content, ackToken: token("t1") });

  it("goes when no other message uses it", () => {
    const { store, emit } = setup();
    const file = join(store.mediaDir, sha256);
    say(emit, picture("M1"));
    say(emit, picture("M2"));
    writeFileSync(file, "x");
    say(emit, erase("M1"));
    expect(existsSync(file)).toBe(true);
    say(emit, erase("M2"));
    expect(existsSync(file)).toBe(false);
  });

  it("goes when the history has the delete", async () => {
    const { store, emit, answered } = setup();
    const file = join(store.mediaDir, sha256);
    say(emit, picture("M1"));
    writeFileSync(file, "x");
    emit({ type: "history", number: "n1", eid: "h1", progress: 1, last: true, messages: [erase("M1")], ackToken: token("h1") } as WhatsAppDriverEvent);
    await expect.poll(() => answered.length).toBe(2);
    expect(existsSync(file)).toBe(false);
  });

  it("does not change the answer when it cannot be deleted", () => {
    const { store, emit, answered, lines } = setup();
    say(emit, picture("M1"));
    mkdirSync(join(store.mediaDir, sha256));
    say(emit, erase("M1"));
    expect(answered.map((a) => a.outcome)).toEqual(["stored", "stored"]);
    expect(lines).toEqual(["a media file could not be deleted"]);
  });
});

describe("a message is stored before the engine hears `stored` (AC-29)", () => {
  it("has the row in the store at the moment of the answer", () => {
    const { answered, emit } = setup();
    emit(live());
    expect(answered).toEqual([{ token: "t1", outcome: "stored", rowsThen: 1 }]);
  });

  it("answers `duplicate` when the engine sends the same message again", () => {
    const { answered, emit } = setup();
    emit(live());
    emit(live());
    expect(answered.map((a) => a.outcome)).toEqual(["stored", "duplicate"]);
  });

  it("answers `failed` when the store cannot write, so the engine keeps the message unconfirmed", () => {
    const { answered, emit, store } = setup();
    store.close();
    emit(live());
    expect(answered.map((a) => a.outcome)).toEqual(["failed"]);
  });

  it("answers `discarded` for a status update", () => {
    const { answered, emit } = setup();
    emit({ ...live(), message: { ...message, chat: "status@broadcast" } });
    expect(answered.map((a) => a.outcome)).toEqual(["discarded"]);
  });

  it("tries again while the pipe is full, then stops", () => {
    vi.useFakeTimers();
    const { answered, emit } = setup(["busy", "busy", "sent"]);
    emit(live());
    vi.advanceTimersByTime(1_000);
    expect(answered).toHaveLength(3);
    expect(answered.every((a) => a.outcome === "stored")).toBe(true);
  });

  it("writes one fixed-label log line when the retry stops, without message content", () => {
    vi.useFakeTimers();
    const { answered, lines, emit } = setup([], { fallback: "busy" });
    emit(live());
    vi.advanceTimersByTime(60_000);
    expect(answered).toHaveLength(51);
    expect(lines).toEqual(["the engine pipe stayed full: an event stays unconfirmed"]);
    expect(lines.join(" ")).not.toContain("1555010001");
  });

  it.each(["refused", "failed"] as const)("writes one log line when the answer is %s", (result) => {
    const { lines, emit } = setup([result]);
    emit(live());
    expect(lines).toEqual([`an answer was ${result}: an event stays unconfirmed`]);
  });

  it("writes no log line when the answer is sent, also after a busy try", () => {
    vi.useFakeTimers();
    const { lines, emit } = setup(["busy", "sent"]);
    emit(live());
    vi.advanceTimersByTime(1_000);
    expect(lines).toEqual([]);
  });

  it("does not answer after it is detached", () => {
    vi.useFakeTimers();
    const { answered, emit, detach, listening } = setup(["busy"]);
    emit(live());
    detach();
    vi.advanceTimersByTime(1_000);
    expect(answered).toHaveLength(1);
    expect(listening()).toBe(false);
  });
});

describe("a reaction or a poll vote is stored before the engine hears `stored`", () => {
  const reaction = { type: "reaction" as const, number: "n1", eid: "e1", chat: person, message: "M1", sender: person, emoji: "x", at: 2, ackToken: token("t1") };
  const vote = { type: "poll_vote" as const, number: "n1", eid: "e2", chat: person, poll: "M1", voter: person, options: ["a".repeat(64)], at: 2, ackToken: token("t2") };

  it("answers each one with what the store did", () => {
    const { answered, emit } = setup();
    for (const event of [reaction, vote, reaction, vote, { ...reaction, emoji: "old", at: 1 }]) emit(event);
    expect(answered.map((a) => [a.token, a.outcome])).toEqual([
      ["t1", "stored"],
      ["t2", "stored"],
      ["t1", "duplicate"],
      ["t2", "duplicate"],
      ["t1", "discarded"],
    ]);
  });

  it("answers `failed` when the store cannot write", () => {
    const { answered, emit, store } = setup();
    store.close();
    emit(reaction);
    emit(vote);
    expect(answered.map((a) => a.outcome)).toEqual(["failed", "failed"]);
  });
});

describe("other events", () => {
  it("stores the details of a group and gives no answer", () => {
    const { answered, emit, store } = setup();
    emit({ type: "group", number: "n1", chat: "120363000000000001@g.us", kind: "group", title: "Team", parent: "120363000000000002@g.us" });
    expect(store.chat("n1", "120363000000000001@g.us")).toMatchObject({ kind: "group", title: "Team", parent: "120363000000000002@g.us" });
    expect(answered).toEqual([]);
  });

  it("stores a call as one message, also when it was missed", () => {
    const { answered, emit, store } = setup();
    const call = { type: "call" as const, number: "n1", chat: person, id: "C1", at: 1, video: false };
    emit({ ...call, eid: "e3", event: "offer", ackToken: token("t3") });
    emit({ ...call, eid: "e4", event: "missed", ackToken: token("t4") });
    expect(answered).toEqual([
      { token: "t3", outcome: "stored", rowsThen: 1 },
      { token: "t4", outcome: "duplicate", rowsThen: 1 },
    ]);
    expect(store.messages("n1", person)).toMatchObject([{ id: "C1", kind: "call", text: null }]);
  });

  it("stores a channel and its post before the answer", () => {
    const { answered, emit, store } = setup();
    const chat = "120363000000000003@newsletter";
    const event = { type: "newsletter" as const, number: "n1", chat };
    emit({ ...event, eid: "e5", title: "News", role: "admin", ackToken: token("t5") });
    emit({ ...event, eid: "e6", post: { ...message, chat, sender: chat }, reactions: [{ emoji: "x", count: 1 }], ackToken: token("t6") });
    expect(answered.map((a) => a.outcome)).toEqual(["stored", "stored"]);
    expect(store.chat("n1", chat)).toMatchObject({ title: "News" });
    expect(store.messages("n1", chat)).toMatchObject([{ id: "M1", reactions: [{ emoji: "x", count: 1 }] }]);
  });
});

const historyEvent = (ids: string[], extra: { eid?: string; tokenName?: string; progress?: number; last?: boolean } = {}) => ({
  type: "history" as const,
  number: "n1",
  eid: extra.eid ?? "h1",
  messages: ids.map((id) => ({ ...message, id })),
  last: extra.last ?? false,
  progress: extra.progress,
  ackToken: token(extra.tokenName ?? "th1"),
});

/** Waits until the history queue answered `count` events. */
async function settle(answered: unknown[], count: number): Promise<void> {
  for (let i = 0; i < 50 && answered.length < count; i++) await new Promise((resolve) => setImmediate(resolve));
}

describe("a history batch is stored before the engine hears `stored` (AC-32)", () => {
  it("has every row in the store at the moment of the answer, tagged as history", async () => {
    const { store, answered, emit } = setup();
    emit(historyEvent(["H1", "H2", "H3"]));
    await settle(answered, 1);
    expect(answered).toEqual([{ token: "th1", outcome: "stored", rowsThen: 3 }]);
    expect(store.messages("n1", person).every((m) => m.source === "history")).toBe(true);
  });

  it("answers `duplicate` for a batch that the engine sends again", async () => {
    const { answered, emit } = setup();
    emit(historyEvent(["H1", "H2"]));
    emit(historyEvent(["H1", "H2"], { tokenName: "th2" }));
    await settle(answered, 2);
    expect(answered.map((a) => a.outcome)).toEqual(["stored", "duplicate"]);
  });

  it("answers in the order that the batches came", async () => {
    const { answered, emit } = setup();
    emit(historyEvent(["A1"], { tokenName: "first" }));
    emit(historyEvent(["B1"], { tokenName: "second" }));
    emit(historyEvent(["C1"], { tokenName: "third" }));
    await settle(answered, 3);
    expect(answered.map((a) => a.token)).toEqual(["first", "second", "third"]);
  });

  it("answers `failed` when the store fails, and the next batch still runs", async () => {
    const { store, answered, emit } = setup();
    vi.spyOn(store, "storeMany").mockImplementationOnce(() => {
      throw new Error("fixture failure");
    });
    emit(historyEvent(["H1"], { tokenName: "bad" }));
    emit(historyEvent(["H2"], { tokenName: "good" }));
    await settle(answered, 2);
    expect(answered.map((a) => a.outcome)).toEqual(["failed", "stored"]);
  });

  it("does not take a last batch that was not stored as the end of the import", async () => {
    const { store, answered, imported, emit } = setup();
    vi.spyOn(store, "storeMany").mockImplementationOnce(() => {
      throw new Error("fixture failure");
    });
    emit(historyEvent(["H1"], { last: true }));
    await settle(answered, 1);
    expect(imported).toEqual([]);
    emit(historyEvent(["H1"], { last: true }));
    await settle(answered, 2);
    expect(imported).toEqual([{ numberId: "n1", last: true }]);
  });

  it("reports progress only for a stored batch", async () => {
    const { store, progress, answered, emit } = setup();
    emit(historyEvent(["H1"], { progress: 0.5 }));
    await settle(answered, 1);
    vi.spyOn(store, "storeMany").mockImplementationOnce(() => {
      throw new Error("fixture failure");
    });
    emit(historyEvent(["H2"], { tokenName: "th2", progress: 0.9, last: true }));
    await settle(answered, 2);
    expect(progress).toEqual([{ numberId: "n1", progress: 0.5, last: false }]);
  });

  it("ends a request with the last batch of its answer, or with one that was not stored", async () => {
    const { store, answered, requested, emit } = setup();
    emit({ ...historyEvent(["H1"]), id: "r1" });
    await settle(answered, 1);
    expect(requested).toEqual([]);
    emit({ ...historyEvent(["H2"], { tokenName: "th2", last: true }), id: "r1" });
    emit(historyEvent(["H3"], { tokenName: "th3", last: true }));
    await settle(answered, 3);
    expect(requested).toEqual([{ request: "r1", stored: true }]);
    vi.spyOn(store, "storeMany").mockImplementationOnce(() => { throw new Error("fixture failure"); });
    emit({ ...historyEvent(["H4"], { tokenName: "th4" }), id: "r2" });
    await settle(answered, 4);
    expect(requested.at(-1)).toEqual({ request: "r2", stored: false });
  });

  it("stores a live message between two history batches without waiting", async () => {
    const { answered, emit } = setup();
    emit(historyEvent(["H1"], { tokenName: "th1" }));
    emit(live("LIVE1"));
    // The live answer comes at once. The history answer comes after its batch.
    expect(answered.map((a) => a.token)).toEqual(["t1"]);
    await settle(answered, 2);
    expect(answered.map((a) => a.token)).toEqual(["t1", "th1"]);
  });

  it("sends no answer after detach", async () => {
    const { answered, emit, detach } = setup();
    emit(historyEvent(["H1"]));
    detach();
    await new Promise((resolve) => setImmediate(resolve));
    expect(answered).toEqual([]);
  });
});
