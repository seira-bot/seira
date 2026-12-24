import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { WHATSAPP_UNSEND_WINDOW_MS } from "../../shared/whatsapp-chats.ts";
import type { WaMessage } from "../../shared/whatsapp-wire.ts";
import { chatId } from "./agent-tools.ts";
import { openChatStore } from "./chat-store.ts";
import { WA_QUIET_MS } from "./delivery-state.ts";
import type { WhatsAppRequest, WhatsAppRequestResult } from "./driver.ts";
import { createWhatsAppInbox } from "./inbox.ts";
import type { WaHolder, WaNumber } from "./numbers-config.ts";
import { createWhatsAppPersonActions, type WhatsAppPersonActionsDeps } from "./person-actions.ts";
import { WA_OWNER_ACTIVE_MS } from "./router.ts";

const ANN = "1555010001@s.whatsapp.net", BEN = "1555010002@s.whatsapp.net", SELF = "1555010009@s.whatsapp.net";
const GROUP = "120363000000000001@g.us";
const NOW = 1_800_000_000_000;
const id = (chat: string) => chatId("n1", chat);

const cleanup: (() => void)[] = [];
afterEach(() => { for (const run of cleanup.splice(0).reverse()) run(); });

const bot = (name: string, more: Partial<WaHolder> = {}): WaHolder => ({ id: name, kind: "bot", role: "answers", scope: "all", ...more });
const sales = (members: string[], more: Partial<WaHolder> = {}): WaHolder => ({ id: "Sales", kind: "department", role: "answers", scope: "all", pick: "free", members, ...more });

function setup(number: Partial<WaNumber> = {}, over: Partial<WhatsAppPersonActionsDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "seira-wa-person-"));
  const record: WaNumber = { id: "n1", holders: [bot("b1"), bot("b2")], rules: [], groups: "always", privateChats: [], dailyLimit: 30, ...number };
  const state = { now: NOW, open: true, reply: { ok: true } as WhatsAppRequestResult, runs: 0, answered: false };
  const chats = openChatStore({ dir, now: () => state.now, keepPrivate: (_number, chat) => record.privateChats.includes(chat) });
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }), () => chats.close());
  const numberOf = (one: string) => (one === "n1" ? record : undefined);
  const departments = () => new Map([["Sales", new Set(["b1", "b2", "b3"])]]);
  const requests: WhatsAppRequest[] = [];
  const person = createWhatsAppPersonActions({
    chats, number: numberOf, departments, now: () => state.now, open: () => state.open,
    inbox: createWhatsAppInbox({ chats, number: numberOf, departments, now: () => state.now }),
    request: async (command) => { requests.push(command); return state.reply; },
    run: () => void (state.runs += 1),
    answeredNow: () => state.answered,
    runningTurns: () => new Map([["b1", 0], ["b2", 0], ["b3", 0]]),
    canConfine: () => true,
    ...over,
  });
  const say = (chat: string, name: string, more: Partial<WaMessage> = {}) => chats.store("n1", { chat, id: name, sender: chat === GROUP ? ANN : chat, from_me: false, at: NOW - 1_000, kind: "text", text: `words of ${name}`, ...more }, "live");
  const fromPhone = (chat = ANN) => say(chat, "ME", { from_me: true, sender: SELF, at: NOW });
  const has = (chat = ANN) => chats.delivery.chat("n1", chat).owner?.bot;
  const lines = () => chats.outbox.activity("n1").map(({ event, detail }) => `${event} ${detail}`);
  /** What no bot has got yet, as after the turn that took it. */
  const taken = (chat = ANN) => { chats.delivery.settle(chats.delivery.due("n1", chat)); chats.delivery.setWaiting("n1", chat, true); };
  return { person, chats, record, state, requests, say, fromPhone, has, lines, taken };
}

describe("giving a chat to somebody else", () => {
  it("makes that bot the one that has it, with a line that names no chat", () => {
    const { person, say, chats, has, lines, state } = setup();
    say(ANN, "A1");
    chats.delivery.setOwner("n1", ANN, "b1", NOW);
    expect(person.handTo("n1", id(ANN), { kind: "bot", id: "b2" })).toBe("handed");
    expect(has()).toBe("b2");
    expect(lines()).toEqual(["given b2"]);
    expect(state.runs).toBe(1);
    // It has the chat already: a second click changes nothing.
    expect(person.handTo("n1", id(ANN), { kind: "bot", id: "b2" })).toBe("handed");
    expect(lines()).toHaveLength(1);
  });

  it.each([
    ["is not on the number", {}, "b3"],
    ["can only send", { holders: [bot("b1"), bot("b2", { role: "send" })] }, "b2"],
    ["can only read", { holders: [bot("b1"), bot("b2", { role: "read" })] }, "b2"],
    ["has other chats", { holders: [bot("b1"), bot("b2", { scope: "chosen", chats: [BEN] })] }, "b2"],
    ["has new chats only", { holders: [bot("b1"), bot("b2", { scope: "new" })] }, "b2"],
    ["was deleted", { holders: [bot("b1"), bot("b9")] }, "b9"],
    ["is there only as a department", { holders: [bot("b1"), sales(["b2"])] }, "Sales"],
  ] satisfies [string, Partial<WaNumber>, string][])("refuses a bot that %s", (_name, number, to) => {
    const { person, say, chats, has, lines, state } = setup(number);
    say(ANN, "A1");
    chats.delivery.setOwner("n1", ANN, "b1", NOW);
    expect(person.handTo("n1", id(ANN), { kind: "bot", id: to })).toBe("cannot");
    expect([has(), lines(), state.runs]).toEqual(["b1", [], 0]);
  });

  it("refuses a bot whose AI cannot be confined", () => {
    const { person, say, has } = setup({}, { canConfine: (one) => one !== "b2" });
    say(ANN, "A1");
    expect(person.handTo("n1", id(ANN), { kind: "bot", id: "b2" })).toBe("cannot");
    expect(has()).toBeUndefined();
  });

  it("picks a bot of a department that can take the chat, and not the one that has it", () => {
    // b1 has the chat, and b2 has its own record that gives it less.
    const { person, say, chats, has, record } = setup({ holders: [bot("b2", { role: "read" }), sales(["b1", "b2", "b3"])] });
    say(ANN, "A1");
    chats.delivery.setOwner("n1", ANN, "b1", NOW);
    expect(person.handTo("n1", id(ANN), { kind: "department", id: "Sales" })).toBe("handed");
    expect(has()).toBe("b3");
    record.holders = [bot("b2"), sales(["b3"])];
    expect(person.handTo("n1", id(ANN), { kind: "department", id: "Sales" })).toBe("cannot");
    record.holders = [bot("b2"), sales(["b3"], { role: "read" })];
    expect(person.handTo("n1", id(ANN), { kind: "department", id: "Sales" })).toBe("cannot");
    expect(has()).toBe("b3");
  });

  it("counts for Take turns, and a bot that had the chat long ago can get it again", () => {
    const { person, say, chats, has, state } = setup({ holders: [sales(["b1", "b2", "b3"], { pick: "turns" })] });
    say(ANN, "A1");
    say(BEN, "B1");
    chats.delivery.setLastPicked("n1", "Sales", "b1");
    person.handTo("n1", id(ANN), { kind: "department", id: "Sales" });
    person.handTo("n1", id(BEN), { kind: "department", id: "Sales" });
    expect([has(ANN), has(BEN)]).toEqual(["b2", "b3"]);
    state.now += WA_OWNER_ACTIVE_MS;
    chats.delivery.setLastPicked("n1", "Sales", "b1");
    person.handTo("n1", id(ANN), { kind: "department", id: "Sales" });
    expect(chats.delivery.chat("n1", ANN).owner).toEqual({ bot: "b2", activeAt: state.now });
  });

  it("gives a chat that waits its last message once more, and in a group the last mention", () => {
    const { person, say, chats, taken } = setup({ groups: "mentioned" });
    chats.delivery.numberSeen("n1");
    chats.delivery.setOwnAddresses("n1", [SELF]);
    chats.upsertGroup("n1", { chat: GROUP, kind: "group", title: "Garden", adminsOnly: false, weAdmin: false });
    say(ANN, "A1");
    say(GROUP, "G1", { mentions: [SELF] });
    say(GROUP, "G2");
    for (const [chat, name] of [[ANN, "A1"], [GROUP, "G1"]] as const) {
      taken(chat);
      expect(person.handTo("n1", id(chat), { kind: "bot", id: "b2" })).toBe("handed");
      expect(chats.delivery.due("n1", chat).map(({ message }) => message.id)).toEqual([name]);
    }
  });

  it("does not give a message again that the first bot answered, although its turn still runs", () => {
    const { person, say, chats, taken, state, has } = setup();
    say(ANN, "A1");
    taken();
    state.answered = true;
    expect(person.handTo("n1", id(ANN), { kind: "bot", id: "b2" })).toBe("handed");
    expect([has(), state.runs, chats.delivery.chat("n1", ANN).waiting]).toEqual(["b2", 0, false]);
    expect(chats.delivery.due("n1", ANN)).toEqual([]);
  });

  it("does not end the quiet period", () => {
    const { person, say, fromPhone, chats, taken } = setup();
    say(ANN, "A1");
    fromPhone();
    taken();
    expect(person.handTo("n1", id(ANN), { kind: "bot", id: "b2" })).toBe("handed");
    expect(chats.delivery.chat("n1", ANN).quietUntil).toBe(NOW + WA_QUIET_MS);
    expect(chats.delivery.due("n1", ANN)).toEqual([]);
  });
});

it("does nothing in a chat in Keep private, in one that is not there, or on another number", async () => {
  const { person, say, fromPhone, chats, record, requests, has } = setup();
  say(ANN, "A1");
  fromPhone();
  record.privateChats = [ANN];
  for (const [number, chat] of [["n1", ANN], ["n1", BEN], ["n2", ANN]] as const) {
    expect(person.endQuiet(number, chatId(number, chat))).toBe("no_chat");
    expect(person.handTo(number, chatId(number, chat), { kind: "bot", id: "b2" })).toBe("no_chat");
    expect(await person.unsend(number, chatId(number, chat), 1)).toBe("no_message");
  }
  expect(chats.delivery.chat("n1", ANN).quietUntil).toBe(NOW + WA_QUIET_MS);
  expect([has(), requests]).toEqual([undefined, []]);
});

it("ends the quiet period of one chat", () => {
  const { person, fromPhone, chats } = setup();
  fromPhone(ANN);
  fromPhone(BEN);
  expect(person.endQuiet("n1", id(ANN))).toBe("ended");
  expect([ANN, BEN].map((chat) => chats.delivery.chat("n1", chat).quietUntil)).toEqual([undefined, NOW + WA_QUIET_MS]);
});

describe("a message that came in the quiet period", () => {
  const due = (chats: ReturnType<typeof setup>["chats"], chat = ANN) => chats.delivery.due("n1", chat).map(({ message }) => message.id);
  /** Delivery takes it and starts no turn. */
  const passed = ({ chats }: ReturnType<typeof setup>, chat = ANN) => chats.delivery.settle(chats.delivery.due("n1", chat));

  it("goes to a bot when the person lets bots answer, once", () => {
    const s = setup();
    s.fromPhone();
    s.say(ANN, "A1");
    passed(s);
    expect(s.person.handTo("n1", id(ANN), { kind: "bot", id: "b2" })).toBe("handed");
    expect([due(s.chats), s.state.runs]).toEqual([[], 0]);
    expect(s.person.endQuiet("n1", id(ANN))).toBe("ended");
    expect([due(s.chats), s.state.runs]).toEqual([["A1"], 1]);
    passed(s);
    expect(s.person.endQuiet("n1", id(ANN))).toBe("ended");
    expect([due(s.chats), s.state.runs]).toEqual([[], 1]);
    // The bot that got it can still give it to another one, once.
    s.chats.delivery.setWaiting("n1", ANN, true);
    expect(s.person.handTo("n1", id(ANN), { kind: "bot", id: "b1" })).toBe("handed");
    expect(due(s.chats)).toEqual(["A1"]);
  });

  it("goes to no bot when the person answered it, or when the quiet period is over", () => {
    const s = setup();
    s.say(ANN, "A1");
    s.fromPhone();
    passed(s);
    s.fromPhone(BEN);
    s.say(BEN, "B1");
    passed(s, BEN);
    expect(s.person.endQuiet("n1", id(ANN))).toBe("ended");
    s.state.now += WA_QUIET_MS;
    expect(s.person.endQuiet("n1", id(BEN))).toBe("ended");
    expect([due(s.chats), due(s.chats, BEN), s.state.runs]).toEqual([[], [], 0]);
  });

  it("still goes to a bot after older messages were loaded, and not when the history shows a later answer", () => {
    const own = (name: string, at: number): WaMessage => ({ chat: ANN, id: name, sender: SELF, from_me: true, at, kind: "text", text: "x" });
    for (const [at, given] of [[NOW - 90_000, ["A1"]], [NOW + 2_000, []]] as const) {
      const s = setup();
      s.fromPhone();
      s.say(ANN, "A1", { at: NOW + 1_000 });
      passed(s);
      s.chats.storeMany("n1", [own("O1", at)], "history");
      // What the person writes in another chat is no answer, and a call is not one either.
      s.fromPhone(BEN);
      s.say(ANN, "CALL", { from_me: true, sender: SELF, at: NOW + 3_000, kind: "call" });
      expect(s.person.endQuiet("n1", id(ANN))).toBe("ended");
      expect(due(s.chats)).toEqual(given);
    }
  });

  it("is the last mention in a group where bots answer mentions only", () => {
    const s = setup({ groups: "mentioned" });
    s.chats.delivery.numberSeen("n1");
    s.chats.delivery.setOwnAddresses("n1", [SELF]);
    s.chats.upsertGroup("n1", { chat: GROUP, kind: "group", title: "Garden", adminsOnly: false, weAdmin: false });
    s.say(GROUP, "G0", { mentions: [SELF] });
    s.fromPhone(GROUP);
    s.say(GROUP, "G1");
    passed(s, GROUP);
    s.person.endQuiet("n1", id(GROUP));
    expect(due(s.chats, GROUP)).toEqual([]);
    s.fromPhone(BEN);
    s.chats.store("n1", { chat: GROUP, id: "ME2", sender: SELF, from_me: true, at: NOW, kind: "text", text: "x" }, "live");
    s.say(GROUP, "G2", { mentions: [SELF] });
    s.say(GROUP, "G3");
    passed(s, GROUP);
    s.person.endQuiet("n1", id(GROUP));
    expect(due(s.chats, GROUP)).toEqual(["G2"]);
  });
});

describe("unsending", () => {
  function sent() {
    const s = setup();
    s.say(ANN, "A1");
    s.chats.outbox.prepare({ numberId: "n1", chat: ANN, id: "S1", bot: "b1", text: "An answer", self: SELF });
    s.chats.outbox.settle("n1", "S1", "sent");
    s.fromPhone();
    const rows = s.chats.inbox.messages("n1", ANN, 10);
    return { ...s, seq: rows.find(({ by }) => by === "b1")!.seq, others: rows.filter(({ by }) => by === null).map(({ seq }) => seq) };
  }

  it("deletes the message of a bot, and no message of a person or of another chat", async () => {
    const { person, say, seq, others, requests, lines } = sent();
    say(BEN, "B1");
    expect(others).toHaveLength(2);
    for (const other of [...others, 999]) expect(await person.unsend("n1", id(ANN), other)).toBe("no_message");
    expect(await person.unsend("n1", id(BEN), seq)).toBe("no_message");
    expect(requests).toEqual([]);
    expect(await person.unsend("n1", id(ANN), seq)).toBe("unsent");
    expect(requests).toEqual([{ type: "revoke", number: "n1", chat: ANN, message: "S1" }]);
    expect(lines()).toEqual(["unsent b1", "sent b1"]);
    expect(await person.unsend("n1", id(ANN), seq)).toBe("no_message");
  });

  it("writes one line for two requests at one time", async () => {
    const { person, seq, lines } = sent();
    expect(await Promise.all([person.unsend("n1", id(ANN), seq), person.unsend("n1", id(ANN), seq)])).toEqual(["unsent", "unsent"]);
    expect(lines()).toEqual(["unsent b1", "sent b1"]);
  });

  it("says when it is too late, when WhatsApp refuses, and when WhatsApp stops meanwhile", async () => {
    const { person, seq, state, requests, lines } = sent();
    state.now = NOW + WHATSAPP_UNSEND_WINDOW_MS;
    expect(await person.unsend("n1", id(ANN), seq)).toBe("too_late");
    expect(requests).toEqual([]);
    state.now = NOW;
    for (const [error, uncertain, result] of [["rejected", false, "failed"], ["not_connected", false, "not_running"], ["unavailable", false, "not_running"], ["failed", false, "unsure"], ["timeout", true, "unsure"], ["child_exited", true, "unsure"]] as const) {
      state.reply = { ok: false, error, uncertain };
      expect(await person.unsend("n1", id(ANN), seq)).toBe(result);
    }
    state.reply = { ok: true };
    state.open = false;
    expect(await person.unsend("n1", id(ANN), seq)).toBe("not_running");
    expect(lines()).toEqual(["sent b1"]);
  });
});
