import { describe, expect, it } from "vitest";

import type { ApprovalMode } from "../../shared/approval-mode.ts";
import type { HandoffView } from "../coordinator.ts";
import { waitingWork } from "./waiting-work.ts";

const node = (over: Partial<HandoffView> = {}) => ({ id: "h1", threadId: "ada-work", botId: "ada", ...over }) as HandoffView;
const source = node({ id: "root", threadId: "clive-chat", botId: "clive" });

function world(own: ApprovalMode, from: ApprovalMode) {
  const lowered: string[] = [], unproven: string[] = [];
  const names: Record<string, string> = { ada: "Ada", clive: "Clive" };
  const work = waitingWork({
    store: { bot: (id: string) => (names[id] ? { id, name: names[id] } : undefined), projectBotForTask: () => undefined } as never,
    lower: (target) => { lowered.push(target.threadId); }, turnLevel: () => own, sourceLevel: () => from, handedInUnproven: (threadId) => { unproven.push(threadId); },
  });
  return { ...work, lowered, unproven };
}

describe("work that waited, at its start", () => {
  it("keeps the lent computer only while its level is within the source conversation's (security)", () => {
    const within = world("ask", "auto"); within.lowerLevel(node(), source, false);
    expect(within.unproven).toEqual([]);
    const above = world("auto", "ask"); above.lowerLevel(node(), source, false);
    expect(above.unproven).toEqual(["ada-work"]);
    const room = world("auto", "ask"); room.lowerLevel(node({ groupId: "g1" }), source, false);
    expect(room.unproven).toEqual([]);
  });

  it("lowers the thread only when its level came down from a Chief", () => {
    const w = world("ask", "ask");
    w.lowerLevel(node(), source, false);
    expect(w.lowered).toEqual([]);
    w.lowerLevel(node(), source, true);
    expect(w.lowered).toEqual(["ada-work"]);
  });

  it("names each bot once, and nothing of the work itself", () => {
    expect(world("ask", "ask").blockedQuestion(node(), ["clive", "clive", "gone"])).toBe("This waited for work by Clive, Teammate that was not done. Start it anyway, or close it?");
  });
});
