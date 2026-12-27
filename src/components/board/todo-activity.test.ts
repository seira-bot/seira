import { expect, it } from "vitest";

import type { Todo } from "../../../shared/todo";
import type { Bot } from "@/state/store";
import { botsOf, todoOf } from "../todo/todo-fixtures";
import { todoActivity } from "./todo-activity";

const lines = (extra: Partial<Todo>) =>
  todoActivity(todoOf("one", { botId: "felix", createdAt: 10, ...extra }), { bots: botsOf as unknown as Bot[], todos: new Map(), picker: null }).map((item) => item.text);

it("says who changed what, in the order things happened", () => {
  const changes = [{ name: "Ana", at: 20, what: "title" as const }, { name: "Ben", at: 25, what: "note" as const }, { name: "Ana", at: 40, what: "bot" as const }];
  expect(lines({ changes, startedAt: 30 })).toEqual(["Rama made this todo.", "Ana changed the title.", "Ben changed the note.", "Felix took it.", "Ana chose its bot."]);
});
