import { describe, expect, it, vi } from "vitest";

import type { Message } from "./store.ts";
import { savedWithoutTurn, settleTurnOwed, type UnstartedSendCheck } from "./unstarted-send.ts";

const line = (extra: Partial<Message> = {}): Message =>
  ({ id: "m1", at: 1_000, role: "user", kind: "text", text: "ship it", sendId: "send_0123456789abcdef", turnOwed: true, ...extra }) as Message;

const check = (extra: Partial<Message> = {}, more: Partial<UnstartedSendCheck> = {}): boolean =>
  savedWithoutTurn({ message: line(extra), work: [], starting: false, ...more });

describe("savedWithoutTurn", () => {
  it("is true for a line that owes a turn and that no work followed", () => {
    expect(check()).toBe(true);
    expect(check({ requestPending: true })).toBe(true);
    expect(check({}, { work: [{ createdAt: 900 }] })).toBe(true);
  });

  it("is false for a line that owes no turn", () => {
    expect(check({ turnOwed: undefined })).toBe(false);
  });

  it("is false when a turn ran, is about to run, or was stopped", () => {
    expect(check({}, { work: [{ createdAt: 1_000 }] })).toBe(false);
    expect(check({}, { starting: true })).toBe(false);
    expect(check({ requestCancelled: true })).toBe(false);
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

describe("settleTurnOwed", () => {
  it("takes the mark away only when the run recorded no work", () => {
    const patchMessage = vi.fn();
    settleTurnOwed({ patchMessage }, "t", line(), () => [{ createdAt: 1_000 }]);
    settleTurnOwed({ patchMessage }, "t", line({ turnOwed: undefined }), () => []);
    expect(patchMessage).not.toHaveBeenCalled();
    settleTurnOwed({ patchMessage }, "t", line(), () => [{ createdAt: 900 }]);
    expect(patchMessage).toHaveBeenCalledExactlyOnceWith("t", "m1", { turnOwed: undefined });
  });
});
