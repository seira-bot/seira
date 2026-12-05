// A Chief of Staff raised a teammate's conversation before the teammate kept its own level: the limit takes that back, and the
// same conversation, a queued hand-off and a room turn all stay at the teammate's own level after it.
import { rmSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";

import { approvalModeFor } from "../../shared/approval-mode.ts";
import { DATA_DIR } from "../config.ts";
import type { ModelSelection } from "../contracts.ts";
import { Store, type BotRecord } from "../store.ts";
import { createDelegatedLevel, type Hop } from "./delegated-level.ts";
import { lowerToOwnLevel } from "./keeps-own-level.ts";

const sonnet: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };

beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));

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

    store.patchBot(studio.id, { keepsOwnLevel: true });
    expect(lowerToOwnLevel(store, studio.id)).toEqual([work.threadId]);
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

    expect(lowerToOwnLevel(store, studio.id)).toEqual([work.threadId]);
    expect([level(work.threadId), level(below.threadId), level(custom.threadId)]).toEqual(["edits", "ask", "custom"]);
    expect(store.messagesFor(below.threadId)).toEqual([]);

    store.patchBot(studio.id, { approvalMode: "custom" });
    store.patchTask(studio.id, below.threadId, { approvalMode: "full", autoApprove: false });
    expect(lowerToOwnLevel(store, studio.id)).toContain(below.threadId);
    expect([level(below.threadId), level(custom.threadId)]).toEqual(["ask", "custom"]);
  });
});
