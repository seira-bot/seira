import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import type { WaMessage } from "../../shared/whatsapp-wire.ts";
import { openChatStore } from "./chat-store.ts";
import { createWhatsAppDelivery, type WhatsAppDeliveryDeps, type WhatsAppTurnOptions } from "./deliver.ts";
import type { WaNumber } from "./numbers-config.ts";

// A turn that runs while its chat gets another address, or while the phone number goes to another person.
const ANN = "1555010001@s.whatsapp.net", ANN_LID = "7001@lid", BEN_LID = "7002@lid";
const NOW = new Date(2027, 0, 15, 12).getTime();

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const run of cleanup.splice(0).reverse()) run();
});

function setup(startFails?: () => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "seira-wa-deliver-"));
  const clock = { now: NOW };
  const chats = openChatStore({ dir, now: () => clock.now });
  chats.delivery.historyDone("n1");
  const number: WaNumber = { id: "n1", holders: [{ id: "b1", kind: "bot", role: "answers", scope: "all" }], rules: [], groups: "always", privateChats: [], dailyLimit: 30 };
  const tasks = new Map<string, { threadId: string; whatsapp?: true }>(), turns: WhatsAppTurnOptions[] = [], busy = new Set<string>();
  const can = { confine: true, start: (_bot: string) => true };
  const rows = new Map<string, object[]>(), cut: string[] = [];
  const store = {
    taskByThread: (_bot: string, thread: string) => tasks.get(thread),
    createTask: () => { const task = { threadId: `t${tasks.size + 1}` }; tasks.set(task.threadId, task); return task; },
    patchTask: (_bot: string, thread: string, patch: object) => Object.assign(tasks.get(thread)!, patch),
    messagesFor: (thread: string) => rows.get(thread) ?? [],
    appendMessage: (thread: string, row: object) => { const line = { id: "m", at: 0, ...row }; rows.set(thread, [...(rows.get(thread) ?? []), line]); return line; },
  } as unknown as WhatsAppDeliveryDeps["store"];
  const delivery = createWhatsAppDelivery({ chats, number: () => number, ownAddresses: () => [] }, {
    store, mayStart: () => true, threadBusy: (_bot, thread) => busy.has(thread), canStart: (bot) => can.start(bot), cutByRestart: (thread) => void cut.push(thread), canConfine: () => can.confine,
    startTurn: async (_bot, _prompt, options) => { await startFails?.(); turns.push(options); busy.add(options.threadId); },
    runningTurns: () => new Map(number.holders.map(({ id }) => [id, 0])), departments: () => new Map(), words: () => ({ title: "x", newMessage: "x" }), now: () => clock.now, retryMs: 60_000, log: () => {},
  });
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }), () => chats.close(), () => delivery.stop());
  const settled = () => new Promise((done) => setTimeout(done, 10));
  const receive = async (chat: string, id: string, more: Partial<WaMessage> = {}) => {
    chats.store("n1", { chat, id, sender: chat, from_me: false, at: clock.now, kind: "text", text: `words of ${id}`, ...more }, "live");
    delivery.run();
    await settled();
  };
  const end = async (index: number, ok = true) => {
    busy.delete(turns[index]!.threadId);
    turns[index]!.onSettled({ ok });
    await settled();
  };
  return { chats, number, rows, cut, settled, delivery, turns, receive, end, clock, can, waiting: (chat: string) => chats.delivery.chat("n1", chat).waiting };
}

it("counts an answer by either address for the turn that runs", async () => {
  const s = setup();
  await s.receive(ANN, "A1");
  await s.receive(ANN_LID, "A2", { sender_alt: ANN });
  s.delivery.answered("n1", ANN_LID, true);
  // The turn can still fail, so the chat waits until its end.
  expect(s.waiting(ANN)).toBe(true);
  s.chats.delivery.settle(s.chats.delivery.due("n1", ANN));
  await s.end(0);
  expect(s.waiting(ANN)).toBe(false);
  s.delivery.answered("n1", ANN, false);
  expect(s.waiting(ANN_LID)).toBe(true);
});

it.each([["did not answer", false, true], ["failed after its answer", true, false]])("leaves the chat waiting when the turn %s", async (_name, answered, ok) => {
  const s = setup();
  await s.receive(ANN, "A1");
  if (answered) s.delivery.answered("n1", ANN, true);
  await s.end(0, ok);
  expect(s.waiting(ANN)).toBe(true);
});

it("leaves a chat to the person that was left while a turn ran, also after it got the other address", async () => {
  const s = setup();
  await s.receive(ANN, "A1");
  s.delivery.answered("n1", ANN, true);
  s.can.confine = false;
  await s.receive(ANN_LID, "A2", { sender_alt: ANN });
  expect(s.chats.delivery.due("n1", ANN)).toEqual([]);
  await s.end(0);
  expect(s.waiting(ANN)).toBe(true);
});

it("ends the wait of its own chat only, when the phone number went to another person while it ran", async () => {
  const s = setup();
  await s.receive(ANN, "A1");
  s.delivery.answered("n1", ANN, true);
  s.clock.now += 60 * 24 * 60 * 60_000;
  await s.receive(BEN_LID, "B1", { sender_alt: ANN });
  expect(s.turns).toHaveLength(2);
  expect(s.turns[1]!.threadId).not.toBe(s.turns[0]!.threadId);
  const old = s.chats.delivery.chatOfThread("b1", s.turns[0]!.threadId)!.chat;
  await s.end(0);
  expect(s.waiting(old)).toBe(false);
  expect(s.waiting(BEN_LID)).toBe(true);
});

it("gives nothing back to the new person when the start of a turn fails after the number moved", async () => {
  let fail: (() => void) | undefined;
  const s = setup(() => new Promise((_done, reject) => { fail = () => reject(Object.assign(new Error("held"), { code: "bot_held" })); }));
  await s.receive(ANN, "A1");
  s.clock.now += 60 * 24 * 60 * 60_000;
  s.chats.store("n1", { chat: BEN_LID, id: "B1", sender: BEN_LID, sender_alt: ANN, from_me: false, at: s.clock.now, kind: "text", text: "x" }, "history");
  s.chats.delivery.setOwner("n1", BEN_LID, "b2", 5);
  const old = s.chats.outbox.chats("n1").find((chat) => chat !== BEN_LID)!;
  fail!();
  await new Promise((done) => setTimeout(done, 10));
  expect(s.chats.delivery.chat("n1", BEN_LID)).toMatchObject({ waiting: false, owner: { bot: "b2", activeAt: 5 } });
  expect(s.waiting(old)).toBe(true);
  expect(s.chats.delivery.chat("n1", old).owner).toBeUndefined();
});

it("starts the turn of a chat that came back to its bot before the other one could start, with no word of a restart", async () => {
  let go = () => {};
  const s = setup(() => new Promise((done) => { go = done; }));
  s.number.holders.push({ id: "b2", kind: "bot", role: "answers", scope: "all" });
  s.can.start = (bot) => bot !== "b2";
  await s.receive(ANN, "A1");
  s.chats.delivery.setOwner("n1", ANN, "b2", NOW);
  go();
  await s.settled();
  expect(s.chats.delivery.due("n1", ANN)).toHaveLength(1);
  s.chats.delivery.setOwner("n1", ANN, "b1", NOW);
  await s.end(0);
  go();
  await s.settled();
  expect(s.turns.map(({ threadId }) => threadId)).toEqual(["t1", "t1"]);
  expect(s.chats.delivery.due("n1", ANN)).toEqual([]);
  expect(s.rows.get("t1")).toHaveLength(1);
  expect(s.cut).toEqual([]);
});

it("starts no second turn when the first one answered after the chat came back to its bot", async () => {
  let go = () => {};
  const s = setup(() => new Promise((done) => { go = done; }));
  s.number.holders.push({ id: "b2", kind: "bot", role: "answers", scope: "all" });
  s.can.start = (bot) => bot !== "b2";
  await s.receive(ANN, "A1");
  s.chats.delivery.setOwner("n1", ANN, "b2", NOW);
  go();
  await s.settled();
  s.chats.delivery.setOwner("n1", ANN, "b1", NOW);
  s.delivery.answered("n1", ANN, true);
  await s.end(0);
  expect(s.turns).toHaveLength(1);
  expect(s.chats.delivery.due("n1", ANN)).toEqual([]);
  expect(s.waiting(ANN)).toBe(false);
});

it("knows when the running turn of a chat answered, until a later message is left to the person", async () => {
  const s = setup();
  await s.receive(ANN, "A1");
  expect(s.delivery.answeredNow("n1", ANN)).toBe(false);
  s.delivery.answered("n1", ANN, true);
  expect(s.delivery.answeredNow("n1", ANN)).toBe(true);
  s.can.confine = false;
  await s.receive(ANN, "A2");
  expect(s.delivery.answeredNow("n1", ANN)).toBe(false);
});
