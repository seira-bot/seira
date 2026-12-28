import type { RequestAuth } from "../request-auth.ts";
import { personKey } from "../person-key.ts";
import { describe, expect, it } from "vitest";

import type { Routine } from "../routines.ts";
import { createMemberRoutines, sameRoutineWork } from "./member-routines.ts";

const routine = (over: Partial<Routine> = {}): Routine => ({ id: "r", name: "Count", prompt: "Count", target: "bot", botId: "scout", runOn: "seira", enabled: true,
  schedule: { type: "once", at: 1 }, durationMinutes: 30, nextRunAt: 1, createdAt: 1, updatedAt: 1, ...over } as Routine);

describe("a member's routines", () => {
  const session = (email: string, scopes: string[]) => ({ kind: "session", scopes, session: { id: email, email } }) as unknown as RequestAuth;
  const ana = session("ana@x.test", ["client"]), admin = session("root@x.test", ["admin", "client"]);
  const ANA = personKey({ id: "", email: "ana@x.test" });
  const setup = (kept = true) => {
    const writers = new Map<string, string>(), runs = new Map<string, string>(), opened: string[][] = [];
    const records = { writer: (id: string) => writers.get(id), wrote: (id: string, person: string) => { writers.set(id, person); }, unwrote: (id: string) => { writers.delete(id); } };
    const members = createMemberRoutines({ records: kept ? records : null, runWriter: (id) => runs.get(id), confined: (person) => person === ANA,
      driven: (threadId) => threadId === "confined", opened: (threadId, person) => { opened.push([threadId, person]); } });
    return { writers, runs, opened, members };
  };
  const run = (routineId: string, workflowId?: string) => ({ id: `run of ${routineId}`, routineId, workflowId });

  it("run as the member who wrote them, and go on only in a confined conversation", () => {
    const { members, opened } = setup();
    members.startSaved(ana, undefined, { id: "hers" }, true);
    members.startSaved(admin, undefined, { id: "admins" }, true);
    members.opened(run("hers"), "a");
    members.opened(run("admins"), "b");
    expect(opened).toEqual([["a", ANA]]);
    expect([members.mayJoin(run("hers"), "open"), members.mayJoin(run("hers"), "confined"), members.mayJoin(run("admins"), "open")]).toEqual([false, true, true]);
  });

  it("stay the member's until someone else writes the words", () => {
    const { members } = setup();
    members.startSaved(ana, undefined, { id: "r" }, true);
    members.startSaved(admin, { id: "r" }, { id: "r" }, false);
    expect(members.writer("r")).toBe(ANA);
    members.startSaved(admin, { id: "r" }, { id: "r" }, true);
    expect(members.writer("r")).toBeUndefined();
  });

  it("a run keeps the writer it was made with", () => {
    const { members, runs, opened } = setup();
    runs.set("run of r", ANA);
    members.opened(run("r"), "a");
    expect(opened).toEqual([["a", ANA]]);
    expect(members.mayJoin(run("r"), "open")).toBe(false);
  });

  it("steps a member saved count for whatever starts them, until an admin saves them", () => {
    const { members } = setup();
    members.workflowSaved(ana, "w");
    for (const start of ["routine", "webhook"]) expect(members.writer(start, "w")).toBe(ANA);
    members.workflowSaved(admin, "w");
    expect(members.writer("routine", "w")).toBeUndefined();
  });

  it("words an admin turns into steps stay the member's", () => {
    const { members } = setup();
    members.startSaved(ana, undefined, { id: "r" }, true);
    members.workflowSaved(admin, "w", "r");
    expect(members.writer("hook", "w")).toBe(ANA);
    members.workflowSaved(admin, "of an admin", "other");
    expect(members.writer("other", "of an admin")).toBeUndefined();
  });

  it("a start cut off a member's steps keeps their words", () => {
    const { members, writers } = setup();
    members.workflowSaved(ana, "w");
    members.startSaved(admin, { id: "unlinked", workflowId: "w" }, { id: "unlinked" }, false);
    expect(members.writer("unlinked")).toBe(ANA);
    members.workflowRemoved("w", ["left"]);
    expect([...writers.keys()]).toEqual(["unlinked", "left"]);
  });

  it("nothing is kept where no conversation is confined by its writer", () => {
    const { members } = setup(false);
    members.startSaved(ana, undefined, { id: "r" }, true);
    members.workflowSaved(ana, "w");
    members.workflowRemoved("w", ["r"]);
    expect(members.writer("r", "w")).toBeUndefined();
  });
});

it("a pause or a new time is not a change to what a routine does", () => {
  expect(sameRoutineWork(routine(), routine({ enabled: false, nextRunAt: null, updatedAt: 2, schedule: { type: "once", at: 2 } as Routine["schedule"] }))).toBe(true);
  for (const change of [{ prompt: "Other" }, { name: "Other" }, { botId: "other" }, { access: "read-and-draft" }, { sameConversation: true }, { workflowId: "w" }] as Partial<Routine>[]) {
    expect(sameRoutineWork(routine(), routine(change)), JSON.stringify(change)).toBe(false);
  }
});
