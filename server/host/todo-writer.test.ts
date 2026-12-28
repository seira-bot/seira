import { expect, it } from "vitest";

import type { RequestAuth } from "../request-auth.ts";
import type { TodoRecord } from "../todos.ts";
import { createTodoPeople, type TodoPeopleDeps } from "./todo-writer.ts";

const HERE = { kind: "loopback", scopes: ["admin", "client"] } as RequestAuth;
const signedIn = (id: string) => ({ kind: "session", session: { id }, via: "bearer", scopes: ["client"] }) as unknown as RequestAuth;

const people = (over: Partial<TodoPeopleDeps> = {}) => createTodoPeople({
  actorKey: (auth) => `p_${auth.session.id}`, viewerFor: (auth) => ({ kind: auth.kind === "session" ? "member" : "all" }), nameOf: (person) => person,
  user: () => true, known: () => true, limited: () => true, raises: () => true, ...over,
});

it("takes a request without a sign-in for the owner, and for nobody on a Cloud", () => {
  expect(people().todoPerson(HERE)).toEqual({ viewer: { kind: "all" } });
  expect(people({ nobodyKey: "p_nobody" }).todoPerson(HERE)).toEqual({ key: "p_nobody", viewer: { kind: "member" } });
  expect(people().todoPerson(signedIn("ana"))).toEqual({ key: "p_ana", viewer: { kind: "member" } });
});

it("lets only someone with a user's limits choose the bot, not the owner, an admin or a trusted user", () => {
  const { choosesBot } = people({ limited: (key) => key === "p_ana" });
  expect([{ key: "p_ana" }, { key: "p_rama" }, {}, undefined].map(choosesBot)).toEqual([true, false, false, false]);
});

it("leaves a todo as it is where nobody is a user, also one with no person on record", () => {
  const was: TodoRecord = { id: "t", title: "Old", status: "open", start: { kind: "free" }, rank: 1, madeBy: { kind: "person", name: "Rama" }, attempts: 0, depth: 0, createdAt: 1, updatedAt: 1 };
  for (const by of [undefined, {}, { key: "p_ana" }]) {
    const todo = { ...was, title: "New" };
    expect(people({ user: () => false }).settle(todo, was, undefined, by, 2)).toBe(false);
    expect(todo).toEqual({ ...was, title: "New" });
  }
});
