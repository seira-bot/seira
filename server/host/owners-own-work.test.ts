import { describe, expect, it } from "vitest";

import { createOwnersOwnWork, type OwnersOwnWorkDeps } from "./owners-own-work.ts";

type Lines = ReturnType<OwnersOwnWorkDeps["messages"]>;
const by = (id: string, person?: string, extra: object = {}) => ({ id, role: "user", ...(person ? { sender: { id: person } } : {}), ...extra });

describe("whose message may spend a saved reset", () => {
  const asks = (messages: Lines, extra: Partial<OwnersOwnWorkDeps> = {}) => createOwnersOwnWork({
    alone: () => false, desktop: false, admins: () => new Set(["ada"]), starter: () => undefined, messages: () => messages, request: () => undefined, ...extra,
  })("chat", "asked");

  it("counts every message on a server only its owner reaches", () => {
    expect(asks([by("asked")], { alone: () => true })).toBe(true);
  });

  it("needs an admin behind the message, the conversation and every line in it", () => {
    expect(asks([by("asked", "ada")])).toBe(true);
    expect(asks([by("asked", "ada")], { starter: () => "ada" })).toBe(true);
    expect(asks([by("asked", "ada"), { id: "peer", role: "user", peerAsk: {} }, { id: "bot", role: "bot" }])).toBe(true);
    expect(asks([by("asked", "bob")])).toBe(false);
    expect(asks([by("asked", "ada")], { starter: () => "bob" })).toBe(false);
    expect(asks([by("first", "bob"), by("asked", "ada")])).toBe(false);
    expect(asks([by("asked", "ada"), by("hook", undefined, { webhookPost: {} })], { desktop: true })).toBe(false);
  });

  it("never takes an unknown writer for the owner", () => {
    expect(asks([by("asked")])).toBe(false);
    expect(asks([by("first"), by("asked", "ada")])).toBe(false);
    expect(asks([by("asked", undefined, { sender: { name: "Bob" } })], { desktop: true })).toBe(false);
    expect(asks([by("asked", undefined, { peerAsk: {} })], { starter: () => "ada" })).toBe(false);
    expect(asks([])).toBe(false);
  });

  it("knows the owner at the desktop by the proof of that very message", () => {
    const lines = [by("first"), by("asked")], proof = { messageId: "asked", ownerLine: true } as const;
    expect(asks(lines, { desktop: true, request: () => proof })).toBe(true);
    expect(asks(lines, { desktop: true })).toBe(false);
    expect(asks(lines, { desktop: true, request: () => ({ messageId: "asked" }) })).toBe(false);
    expect(asks(lines, { desktop: true, request: () => ({ ...proof, messageId: "first" }) })).toBe(false);
    expect(asks([by("first", "bob"), by("asked")], { desktop: true, request: () => proof })).toBe(false);
  });
});
