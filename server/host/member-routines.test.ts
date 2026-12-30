import type { Workflow } from "../../shared/workflows.ts";
import type { RequestAuth } from "../request-auth.ts";
import { personKey } from "../person-key.ts";
import { describe, expect, it } from "vitest";

import type { Routine } from "../routines.ts";
import { createMemberRoutines, sameRoutineWork } from "./member-routines.ts";

const routine = (over: Partial<Routine> = {}): Routine => ({ id: "r", name: "Count", prompt: "Count", target: "bot", botId: "scout", runOn: "seira", enabled: true,
  schedule: { type: "once", at: 1 }, durationMinutes: 30, nextRunAt: 1, createdAt: 1, updatedAt: 1, ...over } as Routine);

describe("a member's routines", () => {
  const session = (email: string, scopes: string[]) => ({ kind: "session", scopes, session: { id: email, email } }) as unknown as RequestAuth;
  const key = (email: string) => personKey({ id: "", email });
  const ana = session("ana@x.test", ["client"]), bob = session("bob@x.test", ["client"]), tia = session("tia@x.test", ["client"]), admin = session("root@x.test", ["admin", "client"]);
  const ANA = key("ana@x.test"), BOB = key("bob@x.test"), TIA = key("tia@x.test");
  // The owner's phone: no address, so confined and not a known user.
  const phone = { kind: "session", scopes: ["client"], session: { id: "phone" } } as unknown as RequestAuth, PHONE = personKey({ id: "phone" });
  const setup = (kept = true) => {
    const writers = new Map<string, string>(), runs = new Map<string, string>(), opened: string[][] = [];
    const records = { writer: (id: string) => writers.get(id), wrote: (id: string, person: string) => { writers.set(id, person); }, unwrote: (id: string) => { writers.delete(id); } };
    // Tia is a user an admin trusts: she has records, and is not confined.
    const members = createMemberRoutines({ records: kept ? records : null, runWriter: (id) => runs.get(id), confined: (person) => person === ANA || person === BOB || person === PHONE,
      user: (person) => person === ANA || person === BOB,
      driven: (threadId) => threadId === "confined", opened: (threadId, person) => { opened.push([threadId, person]); } });
    return { writers, runs, opened, members };
  };
  const run = (routineId: string, workflowId?: string) => ({ id: `run of ${routineId}`, routineId, workflowId });
  const start = (prompt: string, workflowId?: string) => ({ id: "r", prompt, ...(workflowId ? { workflowId } : {}) });
  const flow = (instruction: string, over: Partial<Workflow> = {}, x = 0): Workflow =>
    ({ id: "w", name: "W", steps: [{ id: "s", kind: "bot", botId: "b", instruction, position: { x, y: 0 } }], connections: [], createdAt: 1, updatedAt: 1, ...over });

  it("run as the member who wrote them, and go on only in a confined conversation", () => {
    const { members, opened } = setup();
    members.startSaved(ana, undefined, { id: "hers" });
    members.startSaved(admin, undefined, { id: "admins" });
    members.opened(run("hers"), "a");
    members.opened(run("admins"), "b");
    expect(opened).toEqual([["a", ANA]]);
    expect([members.mayJoin(run("hers"), "open"), members.mayJoin(run("hers"), "confined"), members.mayJoin(run("admins"), "open")]).toEqual([false, true, true]);
  });

  it("stay the member's through any save by someone else that keeps the words", () => {
    for (const [other, after] of [[admin, undefined], [tia, TIA], [bob, BOB]] as const) {
      const { members } = setup();
      members.startSaved(ana, undefined, start("Hers"));
      members.startSaved(other, start("Hers"), start("Hers"), true);
      expect(members.writer("r")).toBe(ANA);
      members.startSaved(other, start("Hers"), start("Other"), true);
      expect(members.writer("r")).toBe(after);
    }
  });

  it("become the member's when they change more than the time", () => {
    const { members } = setup();
    members.startSaved(ana, start("Admin's"), start("Admin's"), false);
    expect(members.writer("r")).toBeUndefined();
    members.startSaved(tia, start("Admin's"), start("Admin's"), true);
    expect(members.writer("r")).toBeUndefined();
    members.startSaved(ana, start("Admin's"), start("Admin's"), true);
    expect(members.writer("r")).toBe(ANA);
  });

  it("a run keeps the writer it was made with, and takes a confined one that comes later", () => {
    const { members, runs, opened } = setup();
    runs.set("run of r", ANA);
    members.opened(run("r"), "a");
    expect(opened).toEqual([["a", ANA]]);
    expect(members.mayJoin(run("r"), "open")).toBe(false);
    runs.set("run of r", TIA);
    expect(members.mayJoin(run("r", "w"), "open")).toBe(true);
    members.workflowSaved(ana, undefined, flow("Hers"));
    expect(members.mayJoin(run("r", "w"), "open")).toBe(false);
    expect(members.writer("r", undefined, ANA)).toBe(ANA);
  });

  it("steps a member saved count for whatever starts them, until someone else writes them", () => {
    const { members } = setup();
    members.workflowSaved(ana, undefined, flow("Hers"));
    members.startSaved(tia, undefined, start("copy", "w"));
    for (const id of ["r", "webhook"]) expect(members.writer(id, "w")).toBe(ANA);
    for (const other of [admin, tia]) members.workflowSaved(other, flow("Hers"), flow("Hers", { name: "Other", updatedAt: 2 }, 40));
    expect(members.writer("webhook", "w")).toBe(ANA);
    members.workflowSaved(admin, flow("Hers"), flow("Admin's"));
    expect(members.writer("webhook", "w")).toBeUndefined();
  });

  it("someone else's steps take over what runs them, and a start that still holds the earlier words stays the member's", () => {
    for (const other of [admin, tia]) {
      const { members } = setup();
      members.workflowSaved(ana, undefined, flow("Hers"));
      members.startSaved(ana, undefined, { id: "r", prompt: "copy", workflowId: "w" });
      members.startSaved(ana, undefined, { id: "stale", prompt: "copy", workflowId: "w" });
      const starts = [{ id: "r", prompt: "new copy", workflowId: "w" }, { id: "stale", prompt: "copy", workflowId: "w" }];
      members.workflowSaved(other, flow("Hers"), flow("Hers ", {}, 40), starts, "copy");
      expect(members.writer("r", "w")).toBe(ANA);
      members.workflowSaved(other, flow("Hers"), flow("Other"), starts, "new copy");
      expect([members.writer("r", "w"), members.writer("stale", "w")]).toEqual([other === tia ? TIA : undefined, ANA]);
    }
    const { members } = setup();
    members.startSaved(ana, undefined, start("copy", "w"));
    members.workflowSaved(bob, flow("Hers"), flow("Other"), [start("new copy", "w")], "new copy");
    expect(members.writer("r")).toBe(ANA);
  });

  it("deleted steps that someone puts back stay the member's", () => {
    const { members } = setup();
    members.workflowSaved(ana, undefined, flow("Hers"));
    members.workflowRemoved(flow("Hers"), []);
    members.workflowSaved(admin, undefined, flow("Hers", { id: "back" }));
    members.workflowSaved(admin, undefined, flow("Admin's", { id: "new" }));
    expect([members.writer("r", "back"), members.writer("r", "new")]).toEqual([ANA, undefined]);
  });

  it("steps someone changes and then changes back, or adds a note to, stay the member's", () => {
    const { members } = setup();
    members.workflowSaved(ana, undefined, flow("Hers"));
    members.workflowSaved(admin, flow("Hers"), flow("", { steps: [...flow("Hers").steps, { id: "n", kind: "note", text: "Look", position: { x: 0, y: 0 } }] }));
    expect(members.writer("r", "w")).toBe(ANA);
    members.workflowSaved(admin, flow("Hers"), flow("Slip"));
    expect(members.writer("r", "w")).toBeUndefined();
    members.workflowSaved(admin, flow("Slip"), flow("Hers"));
    expect(members.writer("r", "w")).toBe(ANA);
  });

  it("text that is only trimmed again is the same text", () => {
    const { members } = setup();
    members.startSaved(ana, undefined, start("Hers "));
    members.startSaved(admin, start("Hers "), start("Hers"), true);
    expect(members.writer("r")).toBe(ANA);
  });

  it("a member who only moves a box did not write the steps", () => {
    const { members } = setup();
    members.workflowSaved(ana, flow("Admin's"), flow("Admin's", {}, 40));
    expect(members.writer("r", "w")).toBeUndefined();
    members.workflowSaved(ana, flow("Admin's"), flow("Admin's", { name: "Hers" }));
    expect(members.writer("r", "w")).toBe(ANA);
  });

  it("words turned into steps stay the member's until someone else writes the steps", () => {
    for (const saver of [admin, tia]) {
      const { members } = setup();
      members.startSaved(ana, undefined, start("Hers"));
      members.wordsMoved(saver, "r", "w");
      expect(members.writer("r", "w")).toBe(ANA);
      members.workflowSaved(admin, flow("Hers"), flow("Admin's"));
      expect(members.writer("r", "w")).toBeUndefined();
    }
    const { members } = setup();
    members.wordsMoved(admin, "r", "w");
    expect(members.writer("r", "w")).toBeUndefined();
    members.wordsMoved(ana, "r", "w");
    expect(members.writer("r", "w")).toBe(ANA);
  });

  it("a start cut off a member's steps keeps their words", () => {
    for (const saver of [admin, tia]) {
      const { members, writers } = setup();
      members.startSaved(tia, undefined, start("copy", "w"));
      members.workflowSaved(ana, undefined, flow("Hers"));
      members.startSaved(saver, start("copy", "w"), start("copy"), true);
      expect(members.writer("r")).toBe(ANA);
      members.workflowRemoved(flow("Hers"), ["left"]);
      expect([...writers.keys()]).toEqual(["r", "left"]);
    }
  });

  it("count a user before the owner's phone, whichever of them wrote the start, the steps or the run", () => {
    const { members, runs, opened } = setup();
    members.startSaved(phone, undefined, start("copy", "w"));
    members.workflowSaved(ana, undefined, flow("Hers"));
    expect(members.writer("r", "w")).toBe(ANA);
    expect(members.writer("r", undefined, PHONE)).toBe(PHONE);
    runs.set("run of r", PHONE);
    members.opened(run("r", "w"), "a");
    expect(opened).toEqual([["a", ANA]]);
  });

  it("go from the owner's phone to a user who changes more than the time, and not the other way", () => {
    const { members } = setup();
    members.startSaved(phone, undefined, start("Phone's"));
    members.startSaved(ana, start("Phone's"), start("Phone's"), false);
    expect(members.writer("r")).toBe(PHONE);
    members.startSaved(ana, start("Phone's"), start("Phone's"), true);
    expect(members.writer("r")).toBe(ANA);
    members.startSaved(phone, start("Phone's"), start("Phone's"), true);
    expect(members.writer("r")).toBe(ANA);
    members.workflowSaved(ana, undefined, flow("Hers"));
    members.workflowSaved(phone, flow("Hers"), flow("Phone's"));
    members.workflowSaved(phone, flow("Phone's"), flow("Hers"));
    expect(members.writer("x", "w")).toBe(ANA);
  });

  it("nothing is kept where no conversation is confined by its writer", () => {
    const { members } = setup(false);
    members.startSaved(ana, undefined, start("Hers"));
    members.workflowSaved(ana, undefined, flow("Hers"));
    members.wordsMoved(ana, "r", "w");
    members.workflowRemoved(flow("Hers"), ["r"]);
    expect(members.writer("r", "w")).toBeUndefined();
  });
});

it("a pause or a new time is not a change to what a routine does", () => {
  expect(sameRoutineWork(routine(), routine({ enabled: false, nextRunAt: null, updatedAt: 2, schedule: { type: "once", at: 2 } as Routine["schedule"] }))).toBe(true);
  for (const change of [{ prompt: "Other" }, { name: "Other" }, { botId: "other" }, { access: "read-and-draft" }, { sameConversation: true }, { workflowId: "w" }] as Partial<Routine>[]) {
    expect(sameRoutineWork(routine(), routine(change)), JSON.stringify(change)).toBe(false);
  }
});
