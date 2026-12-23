import { describe, expect, it } from "vitest";

import type { Message } from "./store.ts";
import { savedWithoutTurn, type UnstartedSendCheck } from "./unstarted-send.ts";

const line = (extra: Partial<Message> = {}): Message =>
  ({ id: "m1", at: 1_000, role: "user", kind: "text", text: "ship it", sendId: "send_0123456789abcdef", ...extra }) as Message;

function check(extra: Partial<Message> = {}, more: Partial<UnstartedSendCheck> = {}): boolean {
  const message = line(extra);
  return savedWithoutTurn({ message, messages: [line({ id: "m0", at: 500 }), message], work: [], working: false, startedAt: 2_000, ...more });
}

describe("savedWithoutTurn", () => {
  it("is true for the last line of a chat that an earlier server process saved and never worked on", () => {
    expect(check()).toBe(true);
    expect(check({ requestPending: true })).toBe(true);
    expect(check({}, { work: [{ createdAt: 900 }] })).toBe(true);
  });

  it("is false for a line that this process saved", () => {
    expect(check({}, { startedAt: 1_000 })).toBe(false);
    expect(check({ at: Date.now() }, { startedAt: undefined })).toBe(false);
  });

  it("is false when a turn ran, runs, or was stopped", () => {
    expect(check({}, { work: [{ createdAt: 1_000 }] })).toBe(false);
    expect(check({}, { working: true })).toBe(false);
    expect(check({}, { messages: [line(), line({ id: "m2", at: 1_100, role: "bot" })] })).toBe(false);
    expect(check({ requestPending: false })).toBe(false);
    expect(check({ requestCancelled: true })).toBe(false);
    expect(check({ steered: true })).toBe(false);
    expect(check({ queueId: "q1" })).toBe(false);
  });

  it("is false when someone else, or another route, repeats the line", () => {
    const ana = { id: "p_ana", name: "Ana" };
    expect(check({ sender: ana }, { sender: { id: "p_ana", name: "Ana's phone" } })).toBe(true);
    expect(check({ sender: ana })).toBe(false);
    expect(check({}, { sender: ana })).toBe(false);
    expect(check({ sender: { name: "Safari" } }, { sender: { name: "Chrome" } })).toBe(false);
    expect(check({}, { via: "api" })).toBe(false);
    expect(check({ via: "api" })).toBe(false);
  });
});
