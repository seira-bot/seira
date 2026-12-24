import { describe, expect, it } from "vitest";

import type { ApprovalMode } from "../../shared/approval-mode.ts";
import type { HandoffView } from "../coordinator.ts";
import { waitingWork } from "./waiting-work.ts";

const node = (over: Partial<HandoffView> = {}) => ({ id: "h1", threadId: "ada-work", botId: "ada", ...over }) as HandoffView;
const source = node({ id: "root", threadId: "clive-chat", botId: "clive" });

function world(own: ApprovalMode, from: ApprovalMode, shared = false) {
  const lowered: Array<[string, string]> = [], unproven: string[] = [];
  const names: Record<string, string> = { ada: "Ada", clive: "Clive" };
  const work = waitingWork({
    store: { bot: (id: string) => (names[id] ? { id, name: names[id] } : undefined), projectBotForTask: () => undefined } as never,
    lower: (target, _source, given) => { lowered.push([target.threadId, given]); }, shared: () => shared, turnLevel: () => own, sourceLevel: () => from, handedInUnproven: (threadId) => { unproven.push(threadId); },
  });
  return { ...work, lowered, unproven };
}

describe("work that waited, at its start", () => {
  it("keeps the lent computer only while its level is within the source conversation's (security)", () => {
    const within = world("ask", "auto"); within.lowerLevel(node(), source, undefined);
    expect(within.unproven).toEqual([]);
    const above = world("auto", "ask"); above.lowerLevel(node(), source, undefined);
    expect(above.unproven).toEqual(["ada-work"]);
    const room = world("auto", "ask"); room.lowerLevel(node({ groupId: "g1" }), source, undefined);
    expect(room.unproven).toEqual([]);
  });

  it("lowers the thread only when its level came down from a Chief", () => {
    const w = world("ask", "ask");
    w.lowerLevel(node(), source, undefined);
    expect(w.lowered).toEqual([]);
    w.lowerLevel(node(), source, "auto");
    expect(w.lowered).toEqual([["ada-work", "auto"]]);
  });

  it("says what the work is, and names the bots only where every reader may see them (security)", () => {
    const text = "Write the   announcement\nDefault: post it " + "x".repeat(300);
    const said = world("ask", "ask").blockedQuestion(node({ text }), ["clive", "clive"])!;
    expect(said).toContain("the work by Clive that this waited for was not done: “Write the announcement default post it xxx");
    expect(said).toContain("…”. Start it anyway, or close it?");
    expect(said.length).toBeLessThan(330);
    expect(world("ask", "ask", true).blockedQuestion(node({ text }), ["clive"])).not.toContain("Clive");
    expect(world("ask", "ask").blockedQuestion(node({ text }), ["gone"])).toContain("because work that this waited for was not done");
  });
});
