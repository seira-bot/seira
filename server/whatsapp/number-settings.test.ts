import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WHATSAPP_MAX_RULES, type WhatsAppHolderChange } from "../../shared/whatsapp-number-settings.ts";
import type { WaMessage } from "../../shared/whatsapp-wire.ts";
import { roleIn } from "./access.ts";
import { chatId } from "./agent-tools.ts";
import { openChatStore } from "./chat-store.ts";
import { createWhatsAppInbox } from "./inbox.ts";
import { deleteMediaFiles } from "./media-files.ts";
import { openWhatsAppNumberSettings, type WhatsAppNumberSettingsDeps } from "./number-settings.ts";
import { openNumbersConfig, type WaHolder, type WaNumber } from "./numbers-config.ts";
import { ruleIds } from "./rules.ts";

vi.mock("./media-files.ts", { spy: true });

const ANN = "1555010001@s.whatsapp.net";
const ANN_LID = "900000000000001@lid";
const BEN = "1555010002@s.whatsapp.net";
const BEN_LID = "900000000000002@lid";
const DAY = 24 * 60 * 60_000;
const SECRET = "tangerine";
const NOW = 1_800_000_000_000;

const cleanup: (() => void)[] = [];
beforeEach(() => { vi.useFakeTimers({ now: NOW }); });
afterEach(() => {
  for (const run of cleanup.splice(0).reverse()) run();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function setup(over: Partial<WaNumber> = {}, dir = mkdtempSync(join(tmpdir(), "seira-wa-settings-"))) {
  const wa = join(dir, "wa");
  const numbers = openNumbersConfig(wa);
  if (!existsSync(numbers.file)) {
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    numbers.write({ numbers: [{ id: "n1", holders: [], rules: [], groups: "mentioned", privateChats: [], dailyLimit: 30, ...over }] });
  }
  const chats = openChatStore({ dir: wa, keepPrivate: numbers.keepPrivate });
  let closed = false;
  const bots = new Map([["b1", 0], ["b2", 0], ["b3", 0]]);
  const departments = new Map([["Sales", new Set(["b1", "b2"])], ["Empty", new Set<string>()]]);
  const pending: string[] = [], logged: string[] = [];
  const inbox = createWhatsAppInbox({ chats, number: numbers.number, departments: () => departments, now: Date.now });
  const deps: WhatsAppNumberSettingsDeps = { numbers, removals: { pending: () => pending }, chats, inbox, runningTurns: () => bots, departments: () => departments, log: (line) => void logged.push(line) };
  const settings = openWhatsAppNumberSettings(deps);
  const close = () => {
    if (closed) return;
    closed = true;
    settings.stop();
    chats.close();
  };
  cleanup.push(close);
  let made = 0;
  const say = (chat: string, more: Partial<WaMessage> = {}, source: "live" | "history" = "live") =>
    chats.store("n1", { chat, id: `M${(made += 1)}`, sender: chat, from_me: false, at: Date.now(), kind: "text", text: `${SECRET} ${made}`, ...more }, source);
  const list = () => inbox.list("n1", "all", 50)!.chats;
  const idOf = (end: string) => list().find(({ phoneEnd }) => phoneEnd === end)!.id;
  const number = () => numbers.number("n1")!;
  /** True when a file of the folder holds the word. */
  const onDisk = (word = SECRET) => readdirSync(wa, { recursive: true, withFileTypes: true }).some((file) => file.isFile() && readFileSync(join(file.parentPath, file.name)).includes(word));
  return { dir, wa, deps, numbers, chats, bots, departments, pending, logged, settings, close, say, list, idOf, number, onDisk };
}

const add = (more: object = {}): WhatsAppHolderChange => ({ action: "add", kind: "bot", id: "b1", role: "answers", scope: "all", ...more }) as WhatsAppHolderChange;

describe("the settings of a number", () => {
  it("changes only what the person changed", () => {
    const { settings, number, pending } = setup({ name: "Shop" });
    expect(settings.change("n1", { groups: "never" })).toBe("saved");
    expect(settings.change("n1", { dailyLimit: 0 })).toBe("saved");
    expect(settings.change("n1", { name: "Night desk" })).toBe("saved");
    expect(number()).toMatchObject({ name: "Night desk", groups: "never", dailyLimit: 0, holders: [] });
    expect(settings.change("n9", { groups: "always" })).toBe("no_number");
    pending.push("n1");
    expect(settings.change("n1", { groups: "always" })).toBe("no_number");
    expect(settings.holder("n1", add())).toBe("no_number");
    expect(settings.keepPrivate("n1", "c_0", true)).toBe("no_number");
  });
});

describe("the holders", () => {
  it("adds a bot and a department, changes one, and removes it", () => {
    const { settings, number } = setup();
    expect(settings.holder("n1", add({ role: "read" }))).toBe("saved");
    expect(settings.holder("n1", add({ kind: "department", id: "Sales", scope: "new", pick: "turns" }))).toBe("saved");
    expect(number().holders).toEqual([
      { id: "b1", kind: "bot", role: "read", scope: "all" },
      { id: "Sales", kind: "department", role: "answers", scope: "new", pick: "turns", members: ["b1", "b2"] },
    ]);
    expect(settings.holder("n1", add({ action: "change", role: "send", scope: "new" }))).toBe("saved");
    expect(number().holders.map(({ id, role }) => [id, role])).toEqual([["b1", "send"], ["Sales", "answers"]]);
    expect(settings.holder("n1", { action: "remove", kind: "bot", id: "b1" })).toBe("saved");
    expect(number().holders.map(({ id }) => id)).toEqual(["Sales"]);
  });

  it("refuses a holder twice, one that is gone, and one that another window removed", () => {
    const { settings, number, bots } = setup();
    expect(settings.holder("n1", add({ id: "b9" }))).toBe("no_holder");
    expect(settings.holder("n1", add({ kind: "department", id: "Empty", pick: "free" }))).toBe("no_holder");
    expect(settings.holder("n1", add({ kind: "department", id: "Nowhere", pick: "free" }))).toBe("no_holder");
    settings.holder("n1", add());
    expect(settings.holder("n1", add({ role: "read" }))).toBe("taken");
    expect(settings.holder("n1", add({ action: "change", kind: "department", pick: "free" }))).toBe("gone");
    bots.delete("b1");
    expect(settings.holder("n1", add({ action: "change", role: "read" }))).toBe("no_holder");
    expect(number().holders).toEqual([{ id: "b1", kind: "bot", role: "answers", scope: "all" }]);
    // A bot that is not there any more can still be taken off the number.
    expect(settings.holder("n1", { action: "remove", kind: "bot", id: "b1" })).toBe("saved");
    expect(settings.holder("n1", { action: "remove", kind: "bot", id: "b1" })).toBe("gone");
    expect(settings.holder("n1", add({ action: "change" }))).toBe("gone");
    expect(number().holders).toEqual([]);
  });

  it("removes the rules that name a removed holder, and keeps the others in their order", () => {
    const { settings, number } = setup({
      holders: [{ id: "b1", kind: "bot", role: "answers", scope: "all" }, { id: "b2", kind: "bot", role: "answers", scope: "all" }],
      rules: [{ holder: "b2", from: [ANN] }, { holder: "b1", from: [BEN] }, { holder: "b2", mentions: ["shop"] }],
    });
    expect(settings.holder("n1", { action: "remove", kind: "bot", id: "b1" })).toBe("saved");
    expect(number().rules).toEqual([{ holder: "b2", from: [ANN] }, { holder: "b2", mentions: ["shop"] }]);
  });

  it("gives the number to the bots that a department has now, and keeps the order of those that stay", () => {
    const { settings, number, departments } = setup({ holders: [{ id: "Sales", kind: "department", role: "answers", scope: "all", pick: "turns", members: ["b2", "b1"] }] });
    departments.set("Sales", new Set(["b1", "b2", "b3", "b9"]));
    const change = add({ action: "change", kind: "department", id: "Sales", pick: "turns" });
    settings.holder("n1", change);
    expect(number().holders[0]!.members).toEqual(["b2", "b1", "b3"]);
    departments.set("Sales", new Set(["b1", "b3"]));
    settings.holder("n1", change);
    expect(number().holders[0]!.members).toEqual(["b1", "b3"]);
  });

  it("takes chosen chats by their id, and refuses one that is not there", () => {
    const { settings, number, say, idOf } = setup({ holders: [{ id: "b2", kind: "bot", role: "answers", scope: "chosen", chats: [ANN_LID] }] });
    say(ANN);
    say(BEN);
    expect(settings.holder("n1", add({ scope: "chosen", chats: [idOf("0001"), `c_${"0".repeat(20)}`] }))).toBe("no_chat");
    expect(settings.holder("n1", add({ scope: "chosen", chats: [idOf("0001"), idOf("0001"), idOf("0002")] }))).toBe("saved");
    expect(number().holders[1]).toMatchObject({ scope: "chosen", chats: [ANN, BEN] });
    expect(settings.holder("n1", add({ action: "change", scope: "all" }))).toBe("saved");
    expect(number().holders[1]).toEqual({ id: "b1", kind: "bot", role: "answers", scope: "all" });
  });

  it("keeps a chosen chat that has no message yet", () => {
    const { settings, number } = setup({ holders: [{ id: "b2", kind: "bot", role: "answers", scope: "chosen", chats: [ANN_LID] }] });
    expect(settings.holder("n1", add({ action: "change", id: "b2", role: "read", scope: "chosen", chats: [chatId("n1", ANN_LID)] }))).toBe("saved");
    expect(number().holders).toEqual([{ id: "b2", kind: "bot", role: "read", scope: "chosen", chats: [ANN_LID] }]);
  });
});

describe("a phone number that went to another person", () => {
  /** Ann had the number first, and Ben has it now. */
  function moved(over: Partial<WaNumber>) {
    const all = setup(over);
    all.say(ANN_LID, { sender_alt: ANN });
    vi.setSystemTime(NOW + 60 * DAY);
    all.say(BEN_LID, { sender_alt: ANN });
    expect(all.chats.chatsOf("n1", ANN).toSorted()).toEqual([ANN_LID, BEN_LID]);
    const role = (chat: string) => roleIn(all.number(), "b1", { kind: "direct", addresses: all.chats.inbox.addressesOf("n1", chat), isNew: false }, all.departments);
    return { ...all, role };
  }
  const ann = chatId("n1", ANN_LID), ben = chatId("n1", BEN_LID);

  it.each([["with the other address of the first person", [ANN, ANN_LID]], ["alone", [ANN]]])("gives a holder only the ticked person when it was saved %s", (_name, before) => {
    const { settings, number, role } = moved({ holders: [{ id: "b1", kind: "bot", role: "answers", scope: "chosen", chats: before }] });
    const save = (chats: string[]) => settings.holder("n1", add({ action: "change", scope: "chosen", chats }));
    expect(save([ben, ann])).toBe("saved");
    expect(number().holders[0]!.chats).toEqual(before);
    expect([role(ANN_LID), role(BEN_LID)]).toEqual(["answers", "answers"]);
    expect(save([ben])).toBe("saved");
    expect(number().holders[0]!.chats).toEqual([BEN_LID]);
    expect([role(ANN_LID), role(BEN_LID)]).toEqual([undefined, "answers"]);
  });

  it("gives a rule only the ticked person", () => {
    const { settings, number } = moved({ holders: [{ id: "b1", kind: "bot", role: "answers", scope: "all" }], rules: [{ holder: "b1", from: [ANN] }] });
    expect(settings.rule("n1", { action: "change", rule: ruleIds(number())[0]!, holder: "b1", chats: [ann] })).toBe("saved");
    expect(number().rules).toEqual([{ holder: "b1", from: [ANN_LID] }]);
  });

  it("does not guess whose chat an old id of the phone number is", () => {
    const { settings, number } = moved({ holders: [{ id: "b1", kind: "bot", role: "answers", scope: "chosen", chats: [ANN] }] });
    expect(settings.holder("n1", add({ action: "change", scope: "chosen", chats: [chatId("n1", ANN)] }))).toBe("no_chat");
    expect(number().holders[0]!.chats).toEqual([ANN]);
  });

  it("saves no address that also reaches a chat that is not ticked", () => {
    const { settings, number, chats, say } = setup({ holders: [{ id: "b1", kind: "bot", role: "answers", scope: "chosen", chats: [BEN_LID, ANN_LID] }] });
    say(ANN);
    vi.spyOn(chats, "chatsOf").mockImplementation((_id, address) => (address === ANN ? [ANN, BEN_LID] : [address]));
    const save = (ids: string[]) => settings.holder("n1", add({ action: "change", scope: "chosen", chats: ids }));
    expect(save([chatId("n1", ANN)])).toBe("no_chat");
    expect(save([chatId("n1", ANN), ben])).toBe("saved");
    expect(number().holders[0]!.chats).toEqual([BEN_LID, ANN]);
  });
});

describe("who answers first", () => {
  const holder = (id: string, role: WaHolder["role"] = "answers"): WaHolder => ({ id, kind: "bot", role, scope: "all" });
  const holders = [holder("b1"), holder("b2"), holder("b3", "read")];
  const rules = [{ holder: "b1", mentions: ["one"] }, { holder: "b2", mentions: ["two"] }, { holder: "b1", mentions: ["three"] }];
  const names = ({ rules: now }: WaNumber) => now.map(({ mentions }) => mentions?.[0]);

  it("adds a rule at the end, changes one in its place, and removes one", () => {
    const { settings, number, say, idOf } = setup({ holders });
    say(ANN);
    expect(settings.rule("n1", { action: "add", holder: "b1", chats: [idOf("0001"), idOf("0001")] })).toBe("saved");
    expect(settings.rule("n1", { action: "add", holder: "b2", mentions: [" @Shop  desk ", "shop desk", "@", "Ana"] })).toBe("saved");
    expect(number().rules).toEqual([{ holder: "b1", from: [ANN] }, { holder: "b2", mentions: ["Shop desk", "Ana"] }]);
    expect(settings.rule("n1", { action: "change", rule: ruleIds(number())[0]!, holder: "b2", mentions: ["first"] })).toBe("saved");
    expect(number().rules).toEqual([{ holder: "b2", mentions: ["first"] }, { holder: "b2", mentions: ["Shop desk", "Ana"] }]);
    expect(settings.rule("n1", { action: "remove", rule: ruleIds(number())[0]! })).toBe("saved");
    expect(names(number())).toEqual(["Shop desk"]);
  });

  it.each([
    ["to the start", 2, 0, ["three", "one", "two"]],
    ["one place up", 1, 0, ["two", "one", "three"]],
    ["one place down", 0, 2, ["two", "one", "three"]],
    ["to the end", 0, null, ["two", "three", "one"]],
    ["to its own place", 1, 1, ["one", "two", "three"]],
  ])("moves a rule %s", (_name, from, before, order) => {
    const { settings, number } = setup({ holders, rules });
    const ids = ruleIds(number());
    expect(settings.rule("n1", { action: "move", rule: ids[from]!, before: before === null ? null : ids[before]! })).toBe("saved");
    expect(names(number())).toEqual(order);
  });

  it("changes no other rule when somebody changed, moved or removed the one that was meant", () => {
    const { settings, number } = setup({ holders, rules });
    const [one, two, three] = ruleIds(number());
    settings.rule("n1", { action: "move", rule: three!, before: one! });
    expect(settings.rule("n1", { action: "change", rule: two!, holder: "b1", mentions: ["second"] })).toBe("saved");
    expect(names(number())).toEqual(["three", "one", "second"]);
    const before = number().rules;
    expect(settings.rule("n1", { action: "change", rule: two!, holder: "b1", mentions: ["other"] })).toBe("gone");
    expect(settings.rule("n1", { action: "remove", rule: two! })).toBe("gone");
    expect(settings.rule("n1", { action: "move", rule: two!, before: null })).toBe("gone");
    expect(settings.rule("n1", { action: "move", rule: one!, before: two! })).toBe("gone");
    expect(number().rules).toEqual(before);
  });

  it("refuses a holder that is gone, that may not answer, or that does not have the number", () => {
    const department = { id: "Sales", kind: "department", role: "answers", scope: "all", pick: "free", members: ["b3"] } as const;
    const { settings, number, bots, departments } = setup({ holders: [...holders, { ...department, members: [...department.members] }], rules });
    const add = (id: string) => settings.rule("n1", { action: "add", holder: id, mentions: ["new"] });
    expect(add("b3")).toBe("no_holder");
    expect(add("b9")).toBe("no_holder");
    // Its only member may only read, also inside the department.
    departments.set("Sales", new Set(["b3"]));
    expect(add("Sales")).toBe("no_holder");
    bots.delete("b2");
    expect(add("b2")).toBe("no_holder");
    const id = ruleIds(number())[1]!;
    expect(settings.rule("n1", { action: "change", rule: id, holder: "b2", mentions: ["new"] })).toBe("no_holder");
    expect(number().rules).toEqual(rules);
    // A rule of a bot that is gone can still be moved and removed.
    expect(settings.rule("n1", { action: "move", rule: id, before: null })).toBe("saved");
    expect(settings.rule("n1", { action: "remove", rule: id })).toBe("saved");
    expect(names(number())).toEqual(["one", "three"]);
  });

  it("refuses the same rule twice, a chat that is not there, one rule too many, and a number that is leaving", () => {
    const { settings, number, pending } = setup({ holders, rules });
    expect(settings.rule("n1", { action: "add", holder: "b1", mentions: ["ONE"] })).toBe("taken");
    expect(settings.rule("n1", { action: "change", rule: ruleIds(number())[1]!, holder: "b1", mentions: ["one"] })).toBe("taken");
    expect(settings.rule("n1", { action: "change", rule: ruleIds(number())[0]!, holder: "b1", mentions: ["one"] })).toBe("saved");
    expect(settings.rule("n1", { action: "add", holder: "b1", chats: [`c_${"0".repeat(20)}`] })).toBe("no_chat");
    expect(number().rules).toEqual(rules);
    for (let more = number().rules.length; more < WHATSAPP_MAX_RULES; more += 1) expect(settings.rule("n1", { action: "add", holder: "b1", mentions: [`n${more}`] })).toBe("saved");
    expect(settings.rule("n1", { action: "add", holder: "b1", mentions: ["too many"] })).toBe("full");
    expect(settings.rule("n9", { action: "remove", rule: "r_0" })).toBe("no_number");
    pending.push("n1");
    expect(settings.rule("n1", { action: "add", holder: "b1", mentions: ["late"] })).toBe("no_number");
  });

  it("knows the same rule in another order of its chats or names", () => {
    const { settings, say, idOf } = setup({ holders });
    say(ANN);
    say(BEN);
    const ann = idOf("0001"), ben = idOf("0002");
    expect(settings.rule("n1", { action: "add", holder: "b1", chats: [ann, ben] })).toBe("saved");
    expect(settings.rule("n1", { action: "add", holder: "b1", chats: [ben, ann] })).toBe("taken");
    expect(settings.rule("n1", { action: "add", holder: "b1", mentions: ["Ana", "Ben"] })).toBe("saved");
    expect(settings.rule("n1", { action: "add", holder: "b1", mentions: ["Ben", "Ana"] })).toBe("taken");
  });

  it("saves a rule that was open while its chat got another address", () => {
    const { settings, number, say, idOf } = setup({ holders, rules: [{ holder: "b1", from: [ANN] }] });
    say(ANN);
    const id = idOf("0001");
    say(ANN_LID, { sender_alt: ANN });
    expect(idOf("0001")).not.toBe(id);
    expect(settings.rule("n1", { action: "change", rule: ruleIds(number())[0]!, holder: "b2", chats: [id] })).toBe("saved");
    expect(number().rules).toEqual([{ holder: "b2", from: [ANN] }]);
    expect(settings.rule("n1", { action: "add", holder: "b1", chats: [id] })).toBe("no_chat");
  });

  it("keeps every stored address of a chat that stays ticked", () => {
    const { settings, number, say, idOf } = setup({ holders, rules: [{ holder: "b1", from: [ANN, ANN_LID] }] });
    say(ANN_LID, { sender_alt: ANN });
    say(BEN);
    expect(settings.rule("n1", { action: "change", rule: ruleIds(number())[0]!, holder: "b2", chats: [idOf("0001"), idOf("0002")] })).toBe("saved");
    expect(number().rules).toEqual([{ holder: "b2", from: [ANN, ANN_LID, BEN] }]);
  });

  it("reads the list of chats once for all chosen chats", () => {
    const { settings, chats, say, idOf } = setup({ holders });
    say(ANN);
    say(BEN);
    const ids = [idOf("0001"), idOf("0002")];
    const read = vi.spyOn(chats.inbox, "chats");
    expect(settings.rule("n1", { action: "add", holder: "b1", chats: ids })).toBe("saved");
    expect(settings.holder("n1", add({ action: "change", scope: "chosen", chats: ids }))).toBe("saved");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("keeps a chat of a rule that has no message yet", () => {
    const { settings, number } = setup({ holders, rules: [{ holder: "b1", from: [ANN_LID] }] });
    expect(settings.rule("n1", { action: "change", rule: ruleIds(number())[0]!, holder: "b2", chats: [chatId("n1", ANN_LID)] })).toBe("saved");
    expect(number().rules).toEqual([{ holder: "b2", from: [ANN_LID] }]);
  });
});

describe("Keep private", () => {
  it("leaves no word and no file of the chat, and keeps those of another chat", () => {
    const { settings, chats, wa, say, idOf, list, number, onDisk, logged } = setup();
    const media = (id: string) => ({ media: { mime: "image/png", size: 4, sha256: id.repeat(64), ref: "r" }, kind: "image" as const });
    for (const name of ["a", "b"]) writeFileSync(join(wa, "media", name.repeat(64)), "file");
    say(ANN, media("a"));
    say(ANN);
    say(BEN, { ...media("b"), text: "pear" });
    const id = idOf("0001");
    expect(onDisk()).toBe(true);
    expect(settings.keepPrivate("n1", id, true)).toBe("saved");
    expect(number().privateChats).toEqual([ANN]);
    expect(onDisk()).toBe(false);
    expect(onDisk("pear")).toBe(true);
    expect(readdirSync(join(wa, "media"))).toEqual(["b".repeat(64)]);
    expect(list().find((chat) => chat.id === id)).toMatchObject({ private: true, unread: 0 });
    expect(say(ANN).outcome).toBe("discarded");
    expect(chats.messages("n1", BEN)).toHaveLength(1);
    expect(settings.keepPrivate("n1", id, true)).toBe("saved");
    expect(number().privateChats).toEqual([ANN]);
    expect(settings.keepPrivate("n1", `c_${"0".repeat(20)}`, true)).toBe("no_chat");
    expect(logged).toEqual([]);
  });

  it("starts with new messages when it goes off", () => {
    const { settings, say, idOf, number, onDisk, chats } = setup({ privateChats: [BEN] });
    say(ANN);
    const id = idOf("0001");
    settings.keepPrivate("n1", id, true);
    vi.advanceTimersByTime(10_500);
    const during = Date.now() - 5_000;
    expect(settings.keepPrivate("n1", id, false)).toBe("saved");
    expect(number().privateChats).toEqual([BEN]);
    // The phone sends its older messages again, or somebody edits or reacts to one of them.
    expect(say(ANN, { at: during }, "history").outcome).toBe("discarded");
    expect(say(ANN, { change: "edit" }).outcome).toBe("discarded");
    expect(chats.storeReaction("n1", { chat: ANN, message: "M1", sender: ANN, emoji: "x", at: during })).toBe("discarded");
    expect(chats.storeVote("n1", { chat: ANN, poll: "M1", voter: ANN, options: ["a".repeat(64)], at: during })).toBe("discarded");
    expect(onDisk()).toBe(false);
    // WhatsApp gives whole seconds.
    expect(say(ANN, { at: Math.floor(Date.now() / 1000) * 1000, text: "melon" }).outcome).toBe("stored");
    expect(chats.messages("n1", ANN).map(({ text }) => text)).toEqual(["melon"]);
    expect(settings.keepPrivate("n1", id, false)).toBe("saved");
  });

  it("finds the chat by every address of the person", () => {
    const { settings, say, idOf, number, chats } = setup({ privateChats: [ANN_LID] });
    say(ANN, { sender_alt: ANN_LID });
    const id = idOf("0001");
    expect(settings.keepPrivate("n1", id, false)).toBe("saved");
    expect(number().privateChats).toEqual([]);
    say(ANN);
    expect(chats.messages("n1", ANN_LID)).toHaveLength(1);
    settings.keepPrivate("n1", id, true);
    expect(chats.messages("n1", ANN)).toEqual([]);
    expect(say(ANN_LID).outcome).toBe("discarded");
  });

  it("clears the file again later when it could not at first, also after a restart", () => {
    const first = setup();
    first.say(ANN);
    const clear = vi.spyOn(first.chats, "clearRemovedText").mockImplementation(() => { throw new Error(SECRET); });
    expect(first.settings.keepPrivate("n1", first.idOf("0001"), true)).toBe("saved");
    expect(first.logged).toEqual(["removed text could not be cleared yet"]);
    vi.advanceTimersByTime(60_000);
    expect(clear).toHaveBeenCalledTimes(2);
    first.close();
    const store = openChatStore({ dir: first.wa });
    expect(store.hasRemovedText()).toBe(true);
    store.close();
    const second = setup({}, first.dir);
    expect(second.onDisk()).toBe(false);
    expect(second.chats.hasRemovedText()).toBe(false);
  });

  it("deletes at a start what a run that ended early left of a private chat", () => {
    const first = setup();
    first.say(ANN);
    // Written down, and then the program ended.
    first.numbers.write({ numbers: [{ ...first.number(), privateChats: [ANN] }] });
    first.close();
    const { onDisk, number } = setup({}, first.dir);
    expect(onDisk()).toBe(false);
    expect(number().privateChats).toEqual([ANN]);
  });

  it.each([["the LID", ANN_LID, ANN], ["the phone number", ANN, ANN_LID]])("does not store the private time under an address that it learns later, from %s", (_name, chat, other) => {
    const { settings, chats, say, idOf, onDisk } = setup();
    say(ANN);
    // A bot has had the chat for so long that the number can have another owner by now.
    chats.delivery.setOwner("n1", ANN, "b1", Date.now());
    const id = idOf("0001");
    settings.keepPrivate("n1", id, true);
    vi.setSystemTime(NOW + 60 * DAY);
    expect(settings.keepPrivate("n1", id, false)).toBe("saved");
    expect(say(chat, { sender_alt: other, at: Date.now() - 5 * DAY }, "history").outcome).toBe("discarded");
    expect(chats.messages("n1", ANN_LID)).toEqual([]);
    expect(onDisk()).toBe(false);
    expect(say(chat, { sender_alt: other, text: "melon" }).outcome).toBe("stored");
  });

  it("clears the write-ahead log at the next start when the program ended before it could", () => {
    const first = setup();
    first.say(ANN);
    const reader = new DatabaseSync(join(first.wa, "chats.db"), { readOnly: true });
    cleanup.push(() => reader.close());
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM wa_chat").get();
    expect(first.settings.keepPrivate("n1", first.idOf("0001"), true)).toBe("saved");
    expect(first.logged).toEqual(["removed text could not be cleared yet"]);
    const copy = mkdtempSync(join(tmpdir(), "seira-wa-settings-"));
    cleanup.push(() => rmSync(copy, { recursive: true, force: true }));
    cpSync(first.wa, join(copy, "wa"), { recursive: true });
    const second = setup({}, copy);
    expect(second.onDisk()).toBe(false);
    expect(second.chats.hasRemovedText()).toBe(false);
  });

  it("clears the words of a message that expired before, and rewrites the file only once", () => {
    const first = setup();
    first.say(ANN, { expires_at: NOW + 1_000 });
    vi.advanceTimersByTime(5_000);
    first.chats.purgeExpired();
    first.settings.keepPrivate("n1", first.idOf("0001"), true);
    expect(first.onDisk()).toBe(false);
    // The addresses join later, and nothing of the chat was written since.
    first.say(ANN_LID, { sender_alt: ANN });
    expect(first.chats.makePrivate("n1", ANN).droppedMedia).toEqual([]);
    expect(first.chats.hasRemovedText()).toBe(false);
  });

  it("clears the words again when the chat got messages after the last time", () => {
    const { settings, chats, say, idOf, onDisk } = setup();
    say(ANN);
    const id = idOf("0001");
    settings.keepPrivate("n1", id, true);
    settings.keepPrivate("n1", id, false);
    say(ANN, { expires_at: Date.now() + 1_000 });
    vi.advanceTimersByTime(5_000);
    chats.purgeExpired();
    settings.keepPrivate("n1", id, true);
    expect(onDisk()).toBe(false);
  });

  it("still deletes the chat later when neither the deletion nor going off worked", () => {
    const { settings, chats, say, idOf, number, onDisk } = setup();
    say(ANN);
    const id = idOf("0001");
    const deletion = vi.spyOn(chats, "makePrivate").mockImplementation(() => { throw new Error(SECRET); });
    expect(settings.keepPrivate("n1", id, true)).toBe("saved");
    expect(settings.keepPrivate("n1", id, false)).toBe("failed");
    expect(number().privateChats).toEqual([ANN]);
    deletion.mockRestore();
    vi.advanceTimersByTime(60_000);
    expect(onDisk()).toBe(false);
  });

  it("does not take the new messages with a deletion that failed under another address", () => {
    const first = setup();
    first.say(ANN, { sender_alt: ANN_LID });
    first.settings.stop();
    first.numbers.write({ numbers: [{ ...first.number(), privateChats: [ANN] }] });
    const { makePrivate } = first.chats;
    const busy = (): never => { throw new Error(SECRET); };
    vi.spyOn(first.chats, "makePrivate").mockImplementationOnce(busy).mockImplementationOnce(makePrivate).mockImplementationOnce(busy);
    const settings = openWhatsAppNumberSettings(first.deps);
    cleanup.push(() => settings.stop());
    expect(settings.keepPrivate("n1", first.idOf("0001"), false)).toBe("saved");
    expect(first.onDisk()).toBe(false);
    first.say(ANN_LID, { text: "melon" });
    vi.advanceTimersByTime(120_000);
    expect(first.chats.messages("n1", ANN_LID).map(({ text }) => text)).toEqual(["melon"]);
  });

  it("keeps the chat of another person with the same phone number private", () => {
    const { settings, chats, say, number } = setup({ privateChats: [ANN] });
    say(ANN_LID, { sender_alt: ANN });
    vi.setSystemTime(NOW + 90 * DAY);
    say(BEN_LID, { sender_alt: ANN });
    const id = chatId("n1", BEN_LID);
    expect(settings.keepPrivate("n1", id, false)).toBe("saved");
    expect(number().privateChats).toEqual([ANN_LID]);
    expect(say(ANN_LID).outcome).toBe("discarded");
    expect(say(BEN_LID).outcome).toBe("stored");
    expect(chats.messages("n1", ANN_LID)).toEqual([]);
  });

  it.each([["on", true], ["off again", false]])("still counts for a chat that was set apart when its person gets known: %s", (_name, stays) => {
    const { settings, chats, say, list, onDisk } = setup();
    say(ANN, { text: "old" });
    vi.setSystemTime(NOW + 60 * DAY);
    say(BEN_LID, { sender_alt: ANN, text: "pear" });
    const { id } = list().find((chat) => chat.id !== chatId("n1", BEN_LID))!;
    expect(settings.keepPrivate("n1", id, true)).toBe("saved");
    if (!stays) expect(settings.keepPrivate("n1", id, false)).toBe("saved");
    expect(say(ANN_LID, { sender_alt: ANN, at: NOW + DAY }, "history").outcome).toBe("discarded");
    expect(list().find((chat) => chat.id === chatId("n1", ANN_LID))?.private ?? false).toBe(stays);
    expect(onDisk()).toBe(false);
    expect(say(ANN_LID, { text: "melon" }).outcome).toBe(stays ? "discarded" : "stored");
    expect(chats.messages("n1", BEN_LID).map(({ text }) => text)).toEqual(["pear"]);
    if (stays) expect(settings.keepPrivate("n1", chatId("n1", ANN_LID), false)).toBe("saved");
    expect(say(ANN_LID).outcome).toBe("stored");
  });

  it("shows the new phone number of a person whose old chat was set apart", () => {
    const { say, list } = setup();
    say(ANN);
    vi.setSystemTime(NOW + 60 * DAY);
    say(BEN_LID, { sender_alt: ANN });
    expect(list().map(({ phoneEnd }) => phoneEnd)).toEqual(["0001", "0001"]);
    say(ANN_LID, { sender_alt: ANN, at: NOW + DAY }, "history");
    say(ANN_LID, { sender_alt: "1555010009@s.whatsapp.net" });
    expect(list().find(({ id }) => id === chatId("n1", ANN_LID))!.phoneEnd).toBe("0009");
    expect(list().find(({ id }) => id === chatId("n1", BEN_LID))!.phoneEnd).toBe("0001");
  });

  it("still deletes the chat of the other person when the first try failed", () => {
    const first = setup();
    first.say(ANN_LID, { sender_alt: ANN });
    vi.setSystemTime(NOW + 90 * DAY);
    first.say(BEN_LID, { sender_alt: ANN, text: "pear" });
    first.settings.stop();
    first.numbers.write({ numbers: [{ ...first.number(), privateChats: [ANN] }] });
    vi.spyOn(first.chats, "makePrivate").mockImplementationOnce(() => { throw new Error(SECRET); });
    const settings = openWhatsAppNumberSettings(first.deps);
    cleanup.push(() => settings.stop());
    expect(settings.keepPrivate("n1", chatId("n1", BEN_LID), false)).toBe("saved");
    expect(first.onDisk()).toBe(false);
  });

  it("clears the words of a second chat of the person that joins the private one", () => {
    const { settings, chats, say } = setup();
    say(ANN_LID);
    settings.keepPrivate("n1", chatId("n1", ANN_LID), true);
    say(ANN, { expires_at: Date.now() + 1_000 });
    vi.advanceTimersByTime(5_000);
    chats.purgeExpired();
    say(ANN_LID, { sender_alt: ANN });
    expect(chats.hasRemovedText()).toBe(true);
  });

  it("keeps the later end when the clock went back", () => {
    const { chats, say } = setup();
    chats.endPrivate("n1", [ANN]);
    vi.setSystemTime(NOW - 60_000);
    chats.endPrivate("n1", [ANN]);
    expect(say(ANN, { at: NOW - 30_000 }).outcome).toBe("discarded");
  });

  it("keeps a file that a message of another chat uses too, also one that came later", () => {
    const { settings, wa, say, idOf } = setup();
    const media = { media: { mime: "image/png", size: 4, sha256: "a".repeat(64), ref: "r" }, kind: "image" as const };
    writeFileSync(join(wa, "media", "a".repeat(64)), "file");
    say(ANN, media);
    const id = idOf("0001");
    vi.mocked(deleteMediaFiles).mockImplementationOnce(() => { throw new Error("busy"); });
    settings.keepPrivate("n1", id, true);
    say(BEN, media);
    vi.advanceTimersByTime(60_000);
    expect(readdirSync(join(wa, "media"))).toEqual(["a".repeat(64)]);
  });

  it("stays private when the end of the private time cannot be written, and stops with the server", () => {
    const { settings, chats, say, idOf, number, close } = setup();
    say(ANN);
    const id = idOf("0001");
    settings.keepPrivate("n1", id, true);
    vi.spyOn(chats, "endPrivate").mockImplementationOnce(() => { throw new Error(SECRET); });
    expect(settings.keepPrivate("n1", id, false)).toBe("failed");
    expect(number().privateChats).toEqual([ANN]);
    const checks = vi.spyOn(chats, "hasRemovedText");
    close();
    vi.advanceTimersByTime(180_000);
    expect(checks).not.toHaveBeenCalled();
  });

  it("changes nothing when the records cannot be written", () => {
    const { settings, numbers, say, idOf, chats, logged } = setup();
    say(ANN);
    vi.spyOn(numbers, "write").mockImplementation(() => { throw new Error(ANN); });
    expect(settings.keepPrivate("n1", idOf("0001"), true)).toBe("failed");
    expect(chats.messages("n1", ANN)).toHaveLength(1);
    expect(logged).toEqual(["Keep private could not be changed"]);
  });
});
