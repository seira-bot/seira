import { describe, expect, it } from "vitest";

import { chatCaptureTurn, keepSendOutOfUpkeep, takeKeptOut } from "./memory-chat-turn.ts";
import type { Message } from "./store.ts";

const said = (id: string, extra: Partial<Message> = {}): Message => ({ id, at: 0, role: "user", kind: "text", text: `${id} words`, ...extra });
const replied = (turnId: string, requestMessageId?: string): Message =>
  ({ id: `${turnId}-reply`, at: 0, role: "bot", kind: "text", text: `${turnId} reply`, turnId, ...(requestMessageId ? { requestMessageId } : {}) });
const KEPT_OUT = { memoryUpkeep: false } as const;
const STEERED = { steered: true } as const;
const words = (path: Message[], turnId: string) => chatCaptureTurn(path, turnId)?.person ?? null;

describe("the turn memory upkeep reads in a 1:1 chat", () => {
  it("is the person's line with its reply, never a teammate's ask or a turn with no reply", () => {
    expect(chatCaptureTurn([said("a"), replied("t1", "a")], "t1")).toEqual({ person: "a words", bot: "t1 reply", owner: true, turnId: "t1" });
    expect(chatCaptureTurn([said("a", { sender: { name: "Asha" } }), replied("t1")], "t1")).toMatchObject({ owner: false });
    expect(chatCaptureTurn([said("a", { peerAsk: { botId: "b2", name: "Pixel" } }), replied("t1")], "t1")).toBeNull();
    expect(chatCaptureTurn([said("a")], "t1")).toBeNull();
  });

  it("leaves out a kept-out line's turn, and only that one", () => {
    const path = [said("a"), replied("t1", "a"), said("job", KEPT_OUT), replied("t2", "job"), said("b"), replied("t3", "b")];
    expect(words(path, "t1")).toBe("a words");
    expect(words(path, "t2")).toBeNull();
    expect(words(path, "t3")).toBe("b words");
  });

  it("leaves it out when the reply names no request", () => {
    expect(words([said("a"), replied("t1"), said("job", KEPT_OUT), replied("t2")], "t2")).toBeNull();
  });

  it("reads the person's own line when a kept-out line was steered into its turn, and the other way round", () => {
    expect(words([said("a"), said("job", { ...KEPT_OUT, ...STEERED }), replied("t1", "a")], "t1")).toBe("a words");
    expect(words([said("job", KEPT_OUT), said("a", STEERED), replied("t1", "job")], "t1")).toBe("a words");
    expect(words([said("job", KEPT_OUT), said("job2", { ...KEPT_OUT, ...STEERED }), replied("t1", "job")], "t1")).toBeNull();
  });

  it("never pairs a kept-out line's reply with a line of another turn", () => {
    // steered into a turn that stopped before it read it, then run as its own
    expect(words([said("a"), said("job", { ...KEPT_OUT, ...STEERED }), replied("t2", "job")], "t2")).toBeNull();
    // the job goes on, once a teammate is done, after a newer message
    const late = [said("job", KEPT_OUT), replied("t1", "job"), said("a"), replied("t2", "a"), replied("t3", "job")];
    expect(words(late, "t3")).toBeNull();
    expect(words([said("a"), replied("t1", "a"), said("job", KEPT_OUT), replied("t2", "job"), replied("t3", "a")], "t3")).toBe("a words");
  });
});

describe("a send kept out of memory upkeep", () => {
  it("is known by its thread and send id, once", () => {
    keepSendOutOfUpkeep("t", "send-1");
    expect(takeKeptOut("other", "send-1")).toEqual({});
    expect(takeKeptOut("t", undefined)).toEqual({});
    expect(takeKeptOut("t", "send-1")).toEqual(KEPT_OUT);
    expect(takeKeptOut("t", "send-1")).toEqual({});
  });
});
