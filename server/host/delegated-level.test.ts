import { describe, expect, it, vi } from "vitest";

import type { ApprovalMode } from "../../shared/approval-mode.ts";
import type { BotRecord } from "../store.ts";
import { createDelegatedLevel, type DelegatedLevelDeps, type Hop } from "./delegated-level.ts";

// Clive (a Chief) handed work to Ada, and Ada's turn hands work on: the chain is the hand-off nodes' parents.
function world(levels: Record<string, ApprovalMode>, nodes: Record<string, Hop>, guest = new Set<string>(), outside = new Set<string>(), tasks: Record<string, { approvalMode?: ApprovalMode; handedLevel?: ApprovalMode }> = {}) {
  const bots: Record<string, Partial<BotRecord>> = {
    clive: { id: "clive", name: "Clive", chiefOfStaff: true }, ada: { id: "ada", name: "Ada" }, bea: { id: "bea", name: "Bea" }, ola: { id: "ola", name: "Ola" },
    sam: { id: "sam", name: "Sam", keepsOwnLevel: true },
  };
  const patched: Array<{ botId: string; threadId: string; approvalMode?: ApprovalMode }> = [];
  const lines: string[] = [];
  const store = {
    bot: (id: string) => bots[id],
    projectBotForTask: () => undefined,
    taskByThread: (_botId: string, threadId: string) => tasks[threadId],
    patchTask: (botId: string, threadId: string, patch: { approvalMode?: ApprovalMode }) => { patched.push({ botId, threadId, ...patch }); if (tasks[threadId]) Object.assign(tasks[threadId], patch); },
    appendMessage: (_threadId: string, message: { tool?: { name: string } }) => { lines.push(message.tool!.name); },
  } as unknown as DelegatedLevelDeps["store"];
  const level = (botId: string, threadId: string) => levels[`${botId}:${threadId}`] ?? levels[botId] ?? "ask";
  const sourceLevel = vi.fn(level);
  const delegated = createDelegatedLevel({
    store, node: id => nodes[id], sourceLevel, turnLevel: (bot, _peer, threadId) => level(bot.id, threadId),
    driverKind: () => "claudeAgent", guestDriven: threadId => guest.has(threadId), handsNoLevel: threadId => outside.has(threadId),
  });
  return { ...delegated, patched, lines, sourceLevel, bot: (id: string) => bots[id] as BotRecord };
}

const chain: Record<string, Hop> = {
  root: { botId: "clive", threadId: "clive-chat" },
  "to-ada": { botId: "ada", threadId: "ada-work", parentId: "root" },
  "room-root": { botId: "clive", threadId: "room" },
  "room-ada": { botId: "ada", threadId: "room", parentId: "room-root" },
  "to-sam": { botId: "sam", threadId: "sam-work", parentId: "root" },
  loop: { botId: "ola", threadId: "ola-chat", parentId: "loop" },
};

describe("a Chief's level, every hop down", () => {
  it("allows a live source reader to resolve a notice returning to the Chief's conversation", () => {
    const w = world({ "clive:clive-chat": "ask" }, chain);
    const own = () => w.roomTurn(w.bot("clive"), "clive-chat", chain["to-ada"]);
    w.sourceLevel.mockImplementation(own);
    expect(own()).toBe("ask");
    expect(w.sourceLevel).not.toHaveBeenCalled();
  });

  it.each(["root", "to-ada"])("keeps the Chief's own level without reading a self-inherited grant from %s", sourceId => {
    const w = world({ "clive:clive-chat": "auto", "clive:room": "edits" }, chain);
    const source = chain[sourceId]!;
    w.apply(w.bot(source.botId), source.threadId, sourceId, w.bot("clive"), "clive-chat");
    expect(w.roomTurn(w.bot("clive"), "room", source)).toBe("edits");
    expect(w.levelOf({ botId: "clive", threadId: "clive-chat" }, source)).toEqual({ level: "auto", driverKind: "claudeAgent" });
    expect(w.sourceLevel).not.toHaveBeenCalled();
    expect(w.patched).toEqual([]);
    expect(w.lines).toEqual([]);
  });

  it("does not read a grant when the immediate sender is the recipient below a Chief", () => {
    const w = world({ "clive:clive-chat": "full", "ada:ada-work": "ask" }, chain);
    w.apply(w.bot("ada"), "ada-work", "to-ada", w.bot("ada"), "ada-other");
    expect(w.sourceLevel).not.toHaveBeenCalled();
    expect(w.patched).toEqual([]);
  });

  it("switches the thread of a teammate's teammate to the Chief conversation's level, and an ordinary bot passes nothing", () => {
    const w = world({ "clive:clive-chat": "auto", ola: "full" }, chain);
    w.apply(w.bot("clive"), "clive-chat", "root", w.bot("ada"), "ada-work");
    w.apply(w.bot("ada"), "ada-work", "to-ada", w.bot("bea"), "bea-work");
    w.apply(w.bot("ola"), "ola-chat", "loop", w.bot("bea"), "bea-other");
    expect(w.patched).toEqual([
      { botId: "ada", threadId: "ada-work", approvalMode: "auto", handedLevel: "auto", autoApprove: false, alwaysAllow: [] },
      { botId: "bea", threadId: "bea-work", approvalMode: "auto", handedLevel: "auto", autoApprove: false, alwaysAllow: [] },
    ]);
    expect(w.lines).toEqual([
      "Ask when it matters — handed on by Clive, a Chief of Staff on Ask when it matters",
      "Ask when it matters — handed on by Ada, from Clive, a Chief of Staff on Ask when it matters",
    ]);
  });

  it("brings nothing down from work that came in from outside: the teammate keeps its own level", () => {
    const w = world({ "clive:clive-chat": "full" }, chain, new Set(), new Set(["clive-chat"]));
    w.apply(w.bot("clive"), "clive-chat", "root", w.bot("ada"), "ada-work");
    expect(w.patched).toEqual([]);
    expect(w.lines).toEqual([]);
    expect(w.levelOf({ botId: "ada", threadId: "ada-work" }, chain["to-ada"]).chief).toBeUndefined();
    const below = world({ "clive:clive-chat": "full", "ada:ada-work": "ask" }, chain, new Set(), new Set(["ada-work"]));
    below.apply(below.bot("ada"), "ada-work", "to-ada", below.bot("bea"), "bea-work");
    expect(below.patched).toEqual([]);
  });

  it("leaves a teammate that keeps its own level on it, a hop down too, and hands its own teammates the Chief's level", () => {
    const w = world({ "clive:clive-chat": "full", "sam:sam-work": "ask" }, chain);
    w.apply(w.bot("clive"), "clive-chat", "root", w.bot("sam"), "sam-work");
    w.apply(w.bot("ada"), "ada-work", "to-ada", w.bot("sam"), "sam-other");
    expect(w.patched).toEqual([]);
    expect(w.lines).toEqual([]);
    w.apply(w.bot("sam"), "sam-work", "to-sam", w.bot("bea"), "bea-work");
    expect(w.patched).toEqual([{ botId: "bea", threadId: "bea-work", approvalMode: "full", handedLevel: "full", autoApprove: false, alwaysAllow: [] }]);
  });

  it("runs a room turn of a teammate that keeps its own level at that level, and records no Chief level for it", () => {
    const w = world({ "clive:room": "full", "sam:room": "ask" }, chain);
    expect(w.roomTurn(w.bot("sam"), "room", chain["room-ada"])).toBe("ask");
    expect(w.levelOf({ botId: "sam", threadId: "room", groupId: "g" }, chain["room-ada"])).toEqual({ level: "ask", driverKind: "claudeAgent" });
    expect(w.levelOf({ botId: "sam", threadId: "sam-work" }, chain["root"])).toEqual({ level: "ask", driverKind: "claudeAgent" });
  });

  it("runs a room turn at the level its hand-off's chain brings down, and a guest's room at Ask", () => {
    const w = world({ "clive:room": "full" }, chain);
    expect(w.roomTurn(w.bot("bea"), "room", chain["room-ada"])).toBe("full");
    expect(w.roomTurn(w.bot("bea"), "room", undefined)).toBe("ask");
    expect(world({ "clive:room": "full" }, chain, new Set(["room"])).roomTurn(w.bot("bea"), "room", chain["room-ada"])).toBe("ask");
  });

  it("gives the runtime the Chief conversation's level only when the target runs at what the chain brought down", () => {
    const lifted = world({ "clive:room": "auto" }, chain);
    expect(lifted.levelOf({ botId: "bea", threadId: "room", groupId: "g" }, chain["room-ada"])).toEqual({ level: "auto", chief: "auto", driverKind: "claudeAgent" });
    // Already higher than the chain, or confined to Ask: the record says what runs, and no Chief level.
    expect(world({ "clive:room": "auto", bea: "full" }, chain).levelOf({ botId: "bea", threadId: "room", groupId: "g" }, chain["room-ada"]))
      .toEqual({ level: "full", driverKind: "claudeAgent" });
    expect(world({ "clive:room": "auto" }, chain, new Set(["room"])).levelOf({ botId: "bea", threadId: "room", groupId: "g" }, chain["room-ada"]))
      .toEqual({ level: "ask", driverKind: "claudeAgent" });
  });
});

describe("work that waited, at its start (security)", () => {
  // Threads that keep what is patched on them, so one change of level meets the next.
  const at = (chief: ApprovalMode, own: ApprovalMode = "ask") => {
    const levels: Record<string, ApprovalMode> = { "clive:clive-chat": chief, ada: own };
    const tasks: Record<string, { approvalMode?: ApprovalMode; handedLevel?: ApprovalMode }> = { "ada-work": {} };
    const w = world(levels, chain, new Set(), new Set(), tasks);
    return { ...w, thread: tasks["ada-work"]!, chief: (now: ApprovalMode) => { levels["clive:clive-chat"] = now; },
      person: (now: ApprovalMode) => { tasks["ada-work"] = { approvalMode: now }; }, level: () => tasks["ada-work"]!.approvalMode,
      handOut: () => w.apply(w.bot("clive"), "clive-chat", "root", w.bot("ada"), "ada-work"),
      start: () => w.lower({ botId: "ada", threadId: "ada-work" }, chain.root) };
  };

  it("takes back what the Chief's conversation no longer hands down, and says so", () => {
    const w = at("auto"); w.handOut();
    w.chief("ask"); w.start();
    expect(w.patched.at(-1)).toEqual({ botId: "ada", threadId: "ada-work", approvalMode: "ask", handedLevel: "ask", autoApprove: false, alwaysAllow: [] });
    expect(w.lines).toHaveLength(2);
  });

  it("takes it back after the Chief's level changed more than once", () => {
    const raised = at("auto"); raised.handOut();
    raised.chief("full"); raised.handOut();
    expect(raised.level()).toBe("full");
    raised.chief("ask"); raised.start();
    expect(raised.level()).toBe("ask");
    const twice = at("full"); twice.handOut();
    twice.chief("auto"); twice.start();
    expect(twice.level()).toBe("auto");
    twice.chief("ask"); twice.start();
    expect(twice.level()).toBe("ask");
  });

  it("changes nothing when the level still holds, never raises one, and leaves a thread without a level of its own", () => {
    const holds = at("auto"); holds.handOut(); holds.start();
    expect(holds.patched).toHaveLength(1);
    const own = at("auto"); own.start();
    expect(own.patched).toEqual([]);
    const raise = at("edits"); raise.handOut(); raise.chief("full"); raise.start();
    expect(raise.level()).toBe("edits");
  });

  it("goes no lower than the bot's own level, and never keeps custom", () => {
    const bots = at("full", "auto"); bots.handOut(); bots.chief("ask"); bots.start();
    expect(bots.level()).toBe("auto");
    const custom = at("full", "custom"); custom.thread.approvalMode = custom.thread.handedLevel = "full"; custom.chief("ask"); custom.start();
    expect(custom.level()).toBe("ask");
  });

  it("leaves a level that the person chose for the thread, also when a Chief hands down the same one", () => {
    for (const chosen of ["full", "auto", "edits", "custom"] as const) {
      const since = at("auto"); since.handOut(); since.person(chosen); since.chief("ask"); since.start();
      expect(since.level(), chosen).toBe(chosen);
    }
    const before = at("auto"); before.person("auto"); before.handOut(); before.chief("ask"); before.start();
    expect(before.level()).toBe("auto");
  });
});
