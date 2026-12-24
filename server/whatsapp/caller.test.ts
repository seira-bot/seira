import { expect, it } from "vitest";

import { acpCapabilities } from "../drivers/acp/capabilities.ts";
import { type TurnFacts, whatsappCaller, whatsappToolset } from "./caller.ts";

const asked: TurnFacts = { bot: "b1", thread: "t1", generation: "g1", depth: 0, fenced: false, room: false, exactNames: true, outside: false, request: { kind: "person", generation: "g1", typedLine: true, origin: { kind: "user" } }, active: () => true };

it("lets a bot use its chats when a person typed the request", () => {
  expect(whatsappCaller(asked)).toMatchObject({ bot: "b1", thread: "t1", turn: "t1 g1", fenced: false, person: true });
});

it.each([
  ["the conversation of a chat", { fenced: true }],
  ["a room", { room: true }],
  ["an engine whose calls have no exact names", { exactNames: false }],
  ["someone outside", { outside: true }],
  ["a teammate", { depth: 1 }],
  ["no known request", { request: undefined }],
  ["a routine", { request: { ...asked.request!, kind: "routine" } }],
  ["a continuation", { request: { ...asked.request!, kind: "continuation" } }],
  ["another turn", { request: { ...asked.request!, generation: "g0" } }],
  ["a line that nobody typed", { request: { ...asked.request!, typedLine: undefined } }],
  ["an outside origin", { request: { ...asked.request!, origin: { kind: "outside" } } }],
  ["an unknown origin", { request: { ...asked.request!, origin: undefined } }],
] satisfies [string, Partial<TurnFacts>][])("does not for %s", (_name, facts) => {
  expect(whatsappCaller({ ...asked, ...facts }).person).toBe(false);
});

it("lists the tools for all chats only in the own conversation of a bot that handles a number, on an engine with exact names", () => {
  const own = { fenced: false, handles: true, room: false, exactNames: true };
  expect(whatsappToolset(own)).toBe("holder");
  for (const less of [{ handles: false }, { room: true }, { exactNames: false }]) expect(whatsappToolset({ ...own, ...less }), JSON.stringify(less)).toBeUndefined();
  expect(whatsappToolset({ ...own, fenced: true, exactNames: false })).toBe("chat");
});

it("does not count an ACP engine as one with exact names, because its calls have a title for people", () => {
  expect(acpCapabilities({} as Parameters<typeof acpCapabilities>[0]).exactToolNames).toBeUndefined();
});
