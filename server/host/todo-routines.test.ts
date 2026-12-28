import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import { createCloudRoutineAuthors } from "../cloud-lending.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { Routine } from "../routines.ts";
import { createTodoRoutines } from "./todo-routines.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const ME = { kind: "loopback", scopes: ["admin", "client"] } as RequestAuth;

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "todo-routines-"));
  dirs.push(dir);
  const authors = createCloudRoutineAuthors(join(dir, "authors.json"));
  let list = [{ id: "r1", name: "Digest", prompt: "Sum up the day", botId: "atlas", target: "bot", runOn: "seira" } as Routine];
  const as: string[] = [];
  const todos = createTodoRoutines({
    routines: () => ({ listRoutines: () => list, create: (input) => { const made = { ...input, id: "r2" } as Routine; list.push(made); return made; } }),
    authors: () => authors, editRefusal: () => null, bodyRefusal: () => null, create: () => list[0]!, update: () => null,
    remove: (id) => { list = list.filter((one) => one.id !== id); authors.remove(id); return true; },
    withWriter: (writer, work) => { as.push(writer); return work(); },
  });
  const deleteAndUndo = () => todos.withPerson(ME, () => { const routines = todos.routines()!; return routines.restore(routines.remove("r1")!); });
  return { authors, todos, as, deleteAndUndo, routine: (id: string) => list.find((one) => one.id === id)! };
}

it("brings a routine back as its writer's, with the owner's rights only when it had them (security)", () => {
  const mine = setup();
  mine.authors.wrote("r1", "p_owner");
  mine.authors.record("r1", mine.routine("r1"));
  expect(mine.deleteAndUndo().id).toBe("r2");
  expect([mine.authors.writer("r2"), mine.authors.authored("r2", mine.routine("r2")), mine.as]).toEqual(["p_owner", true, ["p_owner"]]);
  const theirs = setup();
  theirs.authors.wrote("r1", "p_ana");
  theirs.deleteAndUndo();
  expect([theirs.authors.writer("r2"), theirs.authors.recorded("r2")]).toEqual(["p_ana", false]);
});

it("does not make a routine the owner's again after someone else changed what it runs (security)", () => {
  const { authors, deleteAndUndo, routine } = setup();
  authors.wrote("r1", "p_owner");
  authors.record("r1", { ...routine("r1"), prompt: "What the owner wrote" });
  deleteAndUndo();
  expect([authors.writer("r2"), authors.recorded("r2")]).toEqual([undefined, false]);
});

it("changes a routine only while a person asks (security)", () => {
  const { todos } = setup();
  expect(() => todos.routines()!.remove("r1")).toThrow("Only you can remove a repeating job.");
  expect(() => todos.withPerson(ME, () => { throw new Error("stop"); })).toThrow("stop");
  expect(() => todos.routines()!.remove("r1")).toThrow("Only you can remove a repeating job.");
});
