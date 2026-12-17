import { describe, expect, it } from "vitest";

import type { Viewer } from "../bot-visibility.ts";
import type { BotRecord, GroupRecord } from "../store.ts";
import { createVisibilityHost } from "./visibility-host.ts";

const BOB: Viewer = { kind: "member", email: "bob@example.test" };
const bots = [
  { id: "pub", section: "Ops", threadId: "t-pub" },
  { id: "hr", section: "People", threadId: "t-hr", visibility: { people: ["ada@example.test"] } },
] as unknown as BotRecord[];
const threads = new Map<string, BotRecord>([["t-pub", bots[0]!], ["t-hr", bots[1]!]]);

function hostFor(team: boolean) {
  return createVisibilityHost({
    store: () => ({
      bots, groups: [] as GroupRecord[], bot: (id: string) => bots.find((one) => one.id === id), group: () => undefined,
      botByThread: (id: string) => threads.get(id), groupByThread: () => undefined, patchGroup: () => undefined,
    }) as never,
    routines: () => ({ listRoutines: () => [], listRuns: () => [] }) as never,
    team,
    audiencesFor: () => undefined,
    threadsReferencing: () => [],
  });
}

describe("an id that names nothing", () => {
  it("is refused on a Team Cloud like a hidden one, for every kind", () => {
    const host = hostFor(true);
    const bob = host.visibleTo(BOB);
    expect(bob.everything).toBe(false);
    const seen = (subject: Parameters<typeof host.subjectVisible>[0]) => host.subjectVisible(subject, bob);
    expect(seen({ kind: "thread", id: "t-pub" })).toBe(true);
    expect(seen({ kind: "thread", id: "t-hr" })).toBe(false);
    expect(seen({ kind: "thread", id: "t-none" })).toBe(false);
    expect(seen({ kind: "group", id: "room-none" })).toBe(false);
    expect(seen({ kind: "routine", id: "routine-none" })).toBe(false);
    expect(seen({ kind: "routine-run", id: "run-none" })).toBe(false);
  });

  it("is seen once its thread exists, even when it was asked for before", () => {
    const host = hostFor(true);
    const bob = host.visibleTo(BOB);
    expect(host.threadOwner("t-late")).toBeUndefined();
    expect(host.subjectVisible({ kind: "thread", id: "t-late" }, bob)).toBe(false);
    threads.set("t-late", bots[0]!);
    try {
      expect(host.threadOwner("t-late")).toEqual({ bot: "pub" });
      expect(host.subjectVisible({ kind: "thread", id: "t-late" }, bob)).toBe(true);
    } finally {
      threads.delete("t-late");
    }
  });

  it("is left to the route on a personal install", () => {
    const host = hostFor(false);
    const plain = host.visibleTo(BOB);
    expect(host.subjectVisible({ kind: "thread", id: "t-none" }, plain)).toBe(true);
    expect(host.subjectVisible({ kind: "group", id: "room-none" }, plain)).toBe(true);
    expect(host.subjectVisible({ kind: "routine", id: "routine-none" }, plain)).toBe(true);
    expect(host.subjectVisible({ kind: "routine-run", id: "run-none" }, plain)).toBe(true);
  });
});
