import { expect, it } from "vitest";

import { type TurnFacts, whatsappCaller } from "./caller.ts";

const asked: TurnFacts = { bot: "b1", thread: "t1", generation: "g1", depth: 0, fenced: false, room: false, outside: false, request: { kind: "person", generation: "g1", typedLine: true, origin: { kind: "user" } }, active: () => true };

it("lets a bot use its chats when a person typed the request", () => {
  expect(whatsappCaller(asked)).toMatchObject({ bot: "b1", thread: "t1", turn: "t1 g1", fenced: false, person: true });
});

it.each([
  ["the conversation of a chat", { fenced: true }],
  ["a room", { room: true }],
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
