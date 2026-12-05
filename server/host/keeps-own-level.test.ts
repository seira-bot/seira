// A Chief of Staff raised a teammate's conversation before the teammate kept its own level: the limit takes that back, and the
// same conversation, a queued hand-off and a room turn all stay at the teammate's own level after it.
import { rmSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { approvalModeFor } from "../../shared/approval-mode.ts";
import { DATA_DIR } from "../config.ts";
import type { ModelSelection } from "../contracts.ts";
import { Store, type BotRecord } from "../store.ts";
import { createDelegatedLevel, type Hop } from "./delegated-level.ts";
import { sayBackToOwnLevel, type Lowered } from "./keeps-own-level.ts";

const sonnet: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };

beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));

function turnOn(store: Store, botId: string): string[] {
  const lowered: Lowered[] = [];
  store.patchBot(botId, { keepsOwnLevel: true }, { lowerToOwnLevel: (levels) => { lowered.push(...levels); sayBackToOwnLevel(store, levels); } });
  return lowered.map((entry) => entry.threadId);
}

function failNextSave(store: Store) {
  vi.spyOn(store as unknown as { saveBots(): void }, "saveBots").mockImplementationOnce(() => { throw new Error("disk full"); });
}

function raisedStudio() {
  const store = new Store(() => sonnet);
  const bot = store.createBot({ name: "Studio" });
  store.patchBot(bot.id, { approvalMode: "edits" });
  store.patchTask(bot.id, bot.threadId, { approvalMode: "ask", autoApprove: false });
  const auto = store.createTask(bot.id, "auto", false)!;
  const full = store.createTask(bot.id, "full", false)!;
  const custom = store.createTask(bot.id, "custom", false)!;
  store.patchTask(bot.id, auto.threadId, { approvalMode: "auto", autoApprove: true });
  store.patchTask(bot.id, full.threadId, { approvalMode: "full", autoApprove: false });
  store.patchTask(bot.id, custom.threadId, { approvalMode: "custom", autoApprove: false });
  const levels = (from: Store) => [bot.threadId, auto.threadId, full.threadId, custom.threadId].map((threadId) => approvalModeFor(from.projectBotForTask(bot.id, threadId)!));
  return { store, bot, auto, full, custom, levels };
}

function world() {
  const store = new Store(() => sonnet);
  const chief = store.createBot({ name: "Lead" });
  store.patchBot(chief.id, { chiefOfStaff: true, approvalMode: "full" });
  const studio = store.createBot({ name: "Studio" });
  store.patchBot(studio.id, { approvalMode: "ask" });
  store.patchTask(studio.id, studio.threadId, { approvalMode: "ask", autoApprove: false });
  const work = store.createTask(studio.id, "work", false)!;
  const root: Hop = { botId: chief.id, threadId: chief.threadId };
  const turnLevel = (bot: BotRecord, _peer: boolean, threadId: string) => approvalModeFor(store.projectBotForTask(bot.id, threadId) ?? bot);
  const delegated = createDelegatedLevel({
    store, node: id => (id === "root" ? root : undefined), sourceLevel: () => "full", turnLevel,
    driverKind: () => "claudeAgent", guestDriven: () => false, handsNoLevel: () => false,
  });
  const level = (threadId: string) => approvalModeFor(store.projectBotForTask(studio.id, threadId)!);
  const handOn = () => delegated.apply(store.bot(chief.id)!, chief.threadId, undefined, store.bot(studio.id)!, work.threadId);
  return { store, chief, studio, work, root, delegated, level, handOn };
}

describe("a bot that starts to keep its own level", () => {
  it("takes back a Chief's earlier raise, and the same conversation, a queued hand-off and a room turn stay at its level", () => {
    const { store, studio, work, root, delegated, level, handOn } = world();
    handOn();
    expect(level(work.threadId)).toBe("full");

    expect(turnOn(store, studio.id)).toEqual([work.threadId]);
    expect(level(work.threadId)).toBe("ask");
    expect(store.messagesFor(work.threadId).at(-1)?.tool?.name).toBe("Back to Ask: this bot keeps its own level");

    handOn();
    expect(level(work.threadId)).toBe("ask");
    expect(delegated.levelOf({ botId: studio.id, threadId: work.threadId }, root)).toEqual({ level: "ask", driverKind: "claudeAgent" });
    expect(delegated.roomTurn(store.bot(studio.id)!, "room", root)).toBe("ask");
  });

  it("leaves a conversation at or below the bot's level and a Custom one, and lowers a Custom bot's raised ones to Ask", () => {
    const { store, studio, work, level } = world();
    store.patchBot(studio.id, { approvalMode: "edits" });
    const below = store.createTask(studio.id, "below", false)!;
    const custom = store.createTask(studio.id, "custom", false)!;
    store.patchTask(studio.id, work.threadId, { approvalMode: "auto", autoApprove: true });
    store.patchTask(studio.id, below.threadId, { approvalMode: "ask", autoApprove: false });
    store.patchTask(studio.id, custom.threadId, { approvalMode: "custom", autoApprove: false });

    expect(turnOn(store, studio.id)).toEqual([work.threadId]);
    expect([level(work.threadId), level(below.threadId), level(custom.threadId)]).toEqual(["edits", "ask", "custom"]);
    expect(store.messagesFor(below.threadId)).toEqual([]);

    store.patchBot(studio.id, { approvalMode: "custom" });
    store.patchTask(studio.id, below.threadId, { approvalMode: "full", autoApprove: false });
    expect(turnOn(store, studio.id)).toContain(below.threadId);
    expect([level(below.threadId), level(custom.threadId)]).toEqual(["ask", "custom"]);
  });
});

describe("the limit and the lowered levels are one save", () => {
  it("shows the flag and the lowered levels together after a restart", () => {
    const { store, bot, auto, full, levels } = raisedStudio();
    expect(levels(store)).toEqual(["ask", "auto", "full", "custom"]);

    expect(turnOn(store, bot.id)).toEqual(expect.arrayContaining([auto.threadId, full.threadId]));

    const restarted = new Store(() => sonnet);
    expect(restarted.bot(bot.id)?.keepsOwnLevel).toBe(true);
    expect(levels(restarted)).toEqual(["ask", "edits", "edits", "custom"]);
  });

  it("leaves neither the flag nor a lowered level on disk when the save fails, and a retry lowers them", () => {
    const { store, bot, levels } = raisedStudio();
    const lines = store.messagesFor(bot.threadId).length;
    failNextSave(store);

    expect(() => turnOn(store, bot.id)).toThrow("disk full");
    expect(store.messagesFor(bot.threadId)).toHaveLength(lines);

    const restarted = new Store(() => sonnet);
    expect(restarted.bot(bot.id)?.keepsOwnLevel).toBeUndefined();
    expect(levels(restarted)).toEqual(["ask", "auto", "full", "custom"]);

    expect(turnOn(restarted, bot.id)).toHaveLength(2);
    const again = new Store(() => sonnet);
    expect(again.bot(bot.id)?.keepsOwnLevel).toBe(true);
    expect(levels(again)).toEqual(["ask", "edits", "edits", "custom"]);
  });

  it("lowers by the bot as the same patch leaves it", () => {
    const { store, bot, levels } = raisedStudio();
    store.patchBot(bot.id, { keepsOwnLevel: true, approvalMode: "auto" }, { lowerToOwnLevel: () => {} });
    expect(levels(store)).toEqual(["ask", "auto", "auto", "custom"]);
  });
});
