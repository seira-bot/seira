import { describe, expect, it } from "vitest";

import type { Routine } from "../routines.ts";
import { createMemberRoutines, sameRoutineWork } from "./member-routines.ts";

const routine = (over: Partial<Routine> = {}): Routine => ({ id: "r", name: "Count", prompt: "Count", target: "bot", botId: "scout", runOn: "seira", enabled: true,
  schedule: { type: "once", at: 1 }, durationMinutes: 30, nextRunAt: 1, createdAt: 1, updatedAt: 1, ...over } as Routine);

describe("a member's routines", () => {
  const opened: string[][] = [];
  const members = createMemberRoutines({ writer: (id) => ({ hers: "ana", trusted: "tia" })[id], confined: (person) => person === "ana", driven: (threadId) => threadId === "confined",
    opened: (threadId, person) => { opened.push([threadId, person]); } });

  it("open their conversations as the member who wrote them", () => {
    for (const id of ["hers", "trusted", "admins", undefined]) members.opened(id, `chat of ${id}`);
    expect(opened).toEqual([["chat of hers", "ana"], ["chat of trusted", "tia"]]);
  });

  it("go on only in a conversation that is confined", () => {
    expect(members.mayJoin("hers", "open")).toBe(false);
    expect(members.mayJoin("hers", "confined")).toBe(true);
    for (const id of ["trusted", "admins"]) expect(members.mayJoin(id, "open")).toBe(true);
  });
});

it("a pause or a new time is not a change to what a routine does", () => {
  expect(sameRoutineWork(routine(), routine({ enabled: false, nextRunAt: null, updatedAt: 2, schedule: { type: "once", at: 2 } as Routine["schedule"] }))).toBe(true);
  for (const change of [{ prompt: "Other" }, { name: "Other" }, { botId: "other" }, { access: "read-and-draft" }, { sameConversation: true }, { workflowId: "w" }] as Partial<Routine>[]) {
    expect(sameRoutineWork(routine(), routine(change)), JSON.stringify(change)).toBe(false);
  }
});
