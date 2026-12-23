import { describe, expect, it } from "vitest";

import type { WaMessage } from "../../shared/whatsapp-wire.ts";
import type { WaHolder, WaNumber } from "./numbers-config.ts";
import { routeWhatsAppMessage, WA_LATE_MESSAGE_MS, WA_NO_TURN_REASONS, WA_OWNER_ACTIVE_MS, type WaChatState, type WaRouteInput } from "./router.ts";

const NOW = 1_800_000_000_000;
const CHAT = "person-a@lid";
const GROUP = "group-a@g.us";
const SELF = ["self@s.whatsapp.net", "self@lid"];

const bot = (id: string, more: Partial<WaHolder> = {}): WaHolder => ({ id, kind: "bot", role: "answers", scope: "all", ...more });
const department = (id: string, members: string[], more: Partial<WaHolder> = {}): WaHolder => ({
  id,
  kind: "department",
  role: "answers",
  scope: "all",
  pick: "free",
  members,
  ...more,
});

type Case = {
  number?: Partial<WaNumber>;
  chat?: Partial<WaChatState>;
  message?: Partial<WaMessage>;
  source?: WaRouteInput["source"];
  turns?: Record<string, number>;
  departments?: Record<string, string[]>;
  lastPicked?: Record<string, string>;
  ownAddresses?: string[];
};

function route(given: Case = {}) {
  const holders = given.number?.holders ?? [bot("b1")];
  const everyBot = holders.flatMap((holder) => (holder.kind === "bot" ? [holder.id] : (holder.members ?? [])));
  const everyDepartment = holders.filter((holder) => holder.kind === "department").map((holder) => [holder.id, holder.members ?? []] as const);
  return routeWhatsAppMessage({
    number: { id: "n1", rules: [], groups: "mentioned", privateChats: [], dailyLimit: 30, ...given.number, holders },
    ownAddresses: given.ownAddresses ?? SELF,
    chat: { kind: "direct", isNew: false, ...given.chat },
    message: { chat: CHAT, id: "m1", sender: CHAT, from_me: false, at: NOW - 1000, kind: "text", text: "Hello", ...given.message },
    source: given.source ?? "live",
    now: NOW,
    runningTurns: new Map(Object.entries(given.turns ?? Object.fromEntries(everyBot.map((id) => [id, 0])))),
    departments: new Map((given.departments ? Object.entries(given.departments) : everyDepartment).map(([id, members]) => [id, new Set(members)])),
    lastPicked: new Map(Object.entries(given.lastPicked ?? {})),
  });
}

const inGroup = (given: Case = {}): Case => ({
  ...given,
  chat: { kind: "group", adminsOnly: false, ...given.chat },
  message: { chat: GROUP, mentions: [SELF[1]], ...given.message },
});
const none = (reason: (typeof WA_NO_TURN_REASONS)[number], waiting = false) => ({ turn: false, reason, waiting });

describe("one bot with the Answers role", () => {
  it("gives the message to the only bot of the number", () => {
    expect(route()).toEqual({ turn: true, bot: "b1", holder: "b1", by: "fallback" });
  });

  it("passes over holders that can only send or read", () => {
    const holders = [bot("b1", { role: "send" }), bot("b2", { role: "read" }), bot("b3")];
    expect(route({ number: { holders } })).toMatchObject({ bot: "b3" });
    expect(route({ number: { holders: holders.slice(0, 2) } })).toEqual(none("no_bot", true));
    for (const role of ["read", "send"] as const) expect(route({ number: { holders: [department("d1", ["b1"], { role })] } })).toEqual(none("no_bot", true));
  });

  it("leaves the chat to the person when the number has no holder", () => {
    expect(route({ number: { holders: [] } })).toEqual(none("no_bot", true));
  });
});

describe("the owner of the chat", () => {
  const holders = [bot("b1"), bot("b2")];
  const owned = (activeAt: number, owner = "b2", more: Case = {}) => route({ ...more, number: { holders, ...more.number }, chat: { owner: { bot: owner, activeAt }, ...more.chat } });

  it("keeps the chat while the owner was active in the last 24 hours, also against a rule", () => {
    const rules = [{ holder: "b1", from: [CHAT] }];
    expect(owned(NOW - WA_OWNER_ACTIVE_MS + 1, "b2", { number: { rules } })).toEqual({ turn: true, bot: "b2", holder: "b2", by: "owner" });
    expect(owned(NOW - WA_OWNER_ACTIVE_MS, "b2", { number: { rules } })).toEqual({ turn: true, bot: "b1", holder: "b1", by: "rule" });
  });

  it("keeps the chat with a busy member of a department", () => {
    const number = { holders: [department("d1", ["b1", "b2"])] };
    expect(owned(NOW - 1000, "b2", { number, turns: { b1: 0, b2: 9 } })).toEqual({ turn: true, bot: "b2", holder: "d1", by: "owner" });
  });

  it("does not keep the chat with an owner that may not answer it now", () => {
    const fallback = { turn: true, bot: "b1", holder: "b1", by: "fallback" };
    expect(owned(NOW - 1000, "b9")).toEqual(fallback);
    expect(owned(NOW - 1000, "b2", { turns: { b1: 0 } })).toEqual(fallback);
    expect(owned(NOW - 1000, "b2", { number: { holders: [bot("b1"), bot("b2", { role: "read" })] } })).toEqual(fallback);
    expect(owned(NOW - 1000, "b2", { number: { holders: [bot("b1"), bot("b2", { scope: "chosen", chats: ["other@lid"] })] } })).toEqual(fallback);
  });
});

describe("rules", () => {
  const holders = [bot("b1"), bot("b2"), bot("b3")];

  it("uses the first rule that matches, in order", () => {
    const rules = [
      { holder: "b3", from: ["other@lid"] },
      { holder: "b2", from: [CHAT] },
      { holder: "b1", from: [CHAT] },
    ];
    expect(route({ number: { holders, rules } })).toEqual({ turn: true, bot: "b2", holder: "b2", by: "rule" });
  });

  it("uses the holder of the last rule when none matches", () => {
    const rules = [{ holder: "b2", from: ["other@lid"] }, { holder: "b3", mentions: ["Sales"] }];
    expect(route({ number: { holders, rules } })).toEqual({ turn: true, bot: "b3", holder: "b3", by: "fallback" });
  });

  it("matches a name as a whole word, in any case, with or without @", () => {
    const rules = [{ holder: "b2", mentions: ["C++ (EU)", "Säles", "Co-op/EU", " @ Sales Team ", "销售", "영업팀"] }, { holder: "b1", from: ["other@lid"] }];
    const picked = (text: string) => route({ number: { holders, rules }, message: { text } });
    for (const text of ["ask säles please", "@SÄLES hi", "Sa\u0308les?", "is c++ (eu) open?", "the co-op/eu desk", "sales\n team", "请找销售部", "영업팀에 문의"]) expect(picked(text), text).toMatchObject({ bot: "b2", by: "rule" });
    for (const text of ["presäles", "sälesman", "säles2", "säles_x", "sales", ""]) expect(picked(text), text).toMatchObject({ bot: "b1", by: "fallback" });
  });

  it("matches no name when a file has no text", () => {
    const rules = [{ holder: "b2", mentions: ["Sales"] }, { holder: "b1", from: ["other@lid"] }];
    expect(route({ number: { holders, rules }, message: { kind: "image", text: undefined, media: { mime: "image/png", size: 1 } } })).toMatchObject({ bot: "b1" });
  });

  it("matches nothing with a name that has no word", () => {
    const rules = [{ holder: "b2", mentions: ["@", " "] }, { holder: "b1", from: ["other@lid"] }];
    for (const text of ["hello", "a @ b", "!"]) expect(route({ number: { holders, rules }, message: { text } }), text).toMatchObject({ bot: "b1" });
  });

  it("matches a direct chat by the other address of the person", () => {
    const rules = [{ holder: "b2", from: ["person-a@s.whatsapp.net"] }, { holder: "b1", from: ["other@lid"] }];
    expect(route({ number: { holders, rules }, message: { sender_alt: "person-a@s.whatsapp.net" } })).toMatchObject({ bot: "b2", by: "rule" });
  });

  it("does not match a group by the address of a member", () => {
    const rules = [{ holder: "b2", from: ["person-a@lid"] }, { holder: "b1", from: ["other@lid"] }];
    expect(route(inGroup({ number: { holders, rules } }))).toMatchObject({ bot: "b1", by: "fallback" });
  });

  it("passes over a rule whose holder is gone or was deleted", () => {
    const rules = [{ holder: "gone", from: [CHAT] }, { holder: "b2", from: [CHAT] }, { holder: "b3", from: [CHAT] }];
    expect(route({ number: { holders, rules }, turns: { b1: 0, b3: 0 } })).toEqual({ turn: true, bot: "b3", holder: "b3", by: "rule" });
  });

  it("leaves the chat to the person when the holder of the last rule is gone or was deleted", () => {
    expect(route({ number: { holders, rules: [{ holder: "gone", from: ["other@lid"] }] } })).toEqual(none("no_bot", true));
    expect(route({ number: { holders, rules: [{ holder: "b3", from: ["other@lid"] }] }, turns: { b1: 0, b2: 0 } })).toEqual(none("no_bot", true));
  });
});

describe("a department", () => {
  const members = ["b1", "b2", "b3"];
  const free = { holders: [department("d1", members)] };
  const turns = { holders: [department("d1", members, { pick: "turns" })] };

  it("picks the member with the fewest running turns, and the first one when they are equal", () => {
    expect(route({ number: free, turns: { b1: 2, b2: 1, b3: 1 } })).toEqual({ turn: true, bot: "b2", holder: "d1", by: "fallback" });
  });

  it("picks the next member in order with Take turns", () => {
    const next = (last?: string) => route({ number: turns, turns: { b1: 5, b2: 5, b3: 0 }, lastPicked: last ? { d1: last } : {} });
    expect(next()).toMatchObject({ bot: "b1" });
    expect(next("b1")).toMatchObject({ bot: "b2" });
    expect(next("b3")).toMatchObject({ bot: "b1" });
    expect(next("gone")).toMatchObject({ bot: "b1" });
  });

  it("goes on after a member that was deleted", () => {
    expect(route({ number: turns, turns: { b1: 0, b3: 0 }, lastPicked: { d1: "b1" } })).toMatchObject({ bot: "b3" });
    expect(route({ number: turns, turns: { b1: 0, b3: 0 }, lastPicked: { d1: "b2" } })).toMatchObject({ bot: "b3" });
  });

  it("gives nothing to a bot that left the department", () => {
    expect(route({ number: free, turns: { b1: 0, b2: 1, b3: 2 }, departments: { d1: ["b3"] } })).toMatchObject({ bot: "b3" });
  });

  it("leaves the chat to the person when it has no members or was deleted", () => {
    expect(route({ number: { holders: [department("d1", [])] } })).toEqual(none("no_bot", true));
    expect(route({ number: free, departments: {} })).toEqual(none("no_bot", true));
  });

  it("keeps a member to its own record on the number", () => {
    const withOwn = (own: Partial<WaHolder>) => route({ number: { rules: [{ holder: "d1", from: [CHAT] }], holders: [department("d1", ["b1", "b2"]), bot("b1", own)] } });
    for (const role of ["read", "send"] as const) expect(withOwn({ role })).toMatchObject({ bot: "b2" });
    expect(withOwn({ scope: "chosen", chats: ["other@lid"] })).toMatchObject({ bot: "b2" });
    expect(withOwn({ scope: "chosen", chats: [CHAT] })).toMatchObject({ bot: "b1" });
  });
});

describe("Which chats and Keep private", () => {
  it("gives a holder with chosen chats only those chats", () => {
    const chosen = (chats: string[], message: Partial<WaMessage> = {}) => route({ number: { holders: [bot("b1", { scope: "chosen", chats })] }, message });
    expect(chosen([CHAT])).toMatchObject({ bot: "b1" });
    expect(chosen(["person-a@s.whatsapp.net"], { sender_alt: "person-a@s.whatsapp.net" })).toMatchObject({ bot: "b1" });
    expect(chosen(["other@lid"])).toEqual(none("out_of_scope", true));
  });

  it("gives a holder with new chats only the chats that began after the link", () => {
    const number = { holders: [bot("b1", { scope: "new" })] };
    expect(route({ number, chat: { isNew: true } })).toMatchObject({ bot: "b1" });
    expect(route({ number, chat: { isNew: false } })).toEqual(none("out_of_scope", true));
  });

  it("keeps the scope against a rule that names the chat", () => {
    const holders = [bot("b1", { scope: "chosen", chats: [] }), department("d1", ["b2"], { scope: "new" })];
    const rules = [{ holder: "b1", from: [CHAT] }, { holder: "d1", from: [CHAT] }];
    expect(route({ number: { holders, rules } })).toEqual(none("out_of_scope", true));
  });

  it("starts no turn in Keep private, also with an active owner and by either address of the person", () => {
    const owner = { bot: "b1", activeAt: NOW };
    expect(route({ number: { privateChats: [CHAT] }, chat: { owner } })).toEqual(none("private"));
    expect(route({ number: { privateChats: ["person-a@s.whatsapp.net"] }, message: { sender_alt: "person-a@s.whatsapp.net" } })).toEqual(none("private"));
    expect(route({ number: { privateChats: ["person-a@s.whatsapp.net"] }, chat: { otherAddresses: ["person-a@s.whatsapp.net"] } })).toEqual(none("private"));
    expect(route(inGroup({ number: { privateChats: [GROUP], groups: "always" } }))).toEqual(none("private"));
  });
});

describe("groups and channels", () => {
  it("answers only when the number is mentioned, by either address", () => {
    for (const address of SELF) expect(route(inGroup({ message: { mentions: ["person-b@lid", address] } }))).toMatchObject({ bot: "b1" });
    expect(route(inGroup({ message: { mentions: ["person-b@lid"] } }))).toEqual(none("not_mentioned"));
    expect(route(inGroup({ message: { mentions: undefined } }))).toEqual(none("not_mentioned"));
    expect(route(inGroup({ ownAddresses: [] }))).toEqual(none("not_mentioned"));
  });

  it("needs a mention also from the owner of the chat", () => {
    expect(route(inGroup({ chat: { owner: { bot: "b1", activeAt: NOW } }, message: { mentions: [] } }))).toEqual(none("not_mentioned"));
  });

  it("follows Never and Always", () => {
    expect(route(inGroup({ number: { groups: "never" } }))).toEqual(none("groups_never"));
    expect(route(inGroup({ number: { groups: "always" }, message: { mentions: [] } }))).toMatchObject({ bot: "b1" });
    expect(route({ number: { groups: "never" } })).toMatchObject({ bot: "b1" });
  });

  it("starts no turn where only admins write, in a community or in a channel", () => {
    const always = { groups: "always" as const };
    expect(route(inGroup({ number: always, chat: { adminsOnly: true } }))).toEqual(none("admins_only"));
    expect(route(inGroup({ number: always, chat: { kind: "announcement" } }))).toEqual(none("announcement"));
    expect(route(inGroup({ number: always, chat: { kind: "community" } }))).toEqual(none("community"));
    expect(route(inGroup({ number: always, chat: { kind: "newsletter" } }))).toEqual(none("channel"));
    expect(route({ message: { chat: "status@broadcast" } })).toEqual(none("status"));
  });

  it("leaves a group to the person until its details arrive", () => {
    expect(route(inGroup({ chat: { adminsOnly: undefined } }))).toEqual(none("group_unknown", true));
    expect(route(inGroup({ chat: { adminsOnly: undefined }, message: { mentions: [] } }))).toEqual(none("not_mentioned"));
  });
});

describe("messages that start no turn", () => {
  it("has the limits of 24 and 12 hours", () => {
    expect([WA_OWNER_ACTIVE_MS, WA_LATE_MESSAGE_MS]).toEqual([86_400_000, 43_200_000]);
  });

  it("does not mark a group for an old message that no bot would answer", () => {
    expect(route(inGroup({ message: { at: NOW - WA_LATE_MESSAGE_MS - 1, mentions: [] } }))).toEqual(none("not_mentioned"));
  });

  it("leaves a live message to the person when it is more than 12 hours old", () => {
    expect(route({ message: { at: NOW - WA_LATE_MESSAGE_MS } })).toMatchObject({ bot: "b1" });
    expect(route({ message: { at: NOW - WA_LATE_MESSAGE_MS - 1 } })).toEqual(none("late", true));
    expect(route({ message: { at: NOW - WA_LATE_MESSAGE_MS - 1 }, chat: { quietUntil: NOW + 1 } })).toEqual(none("late", true));
  });

  it("does not mark the chat for a history message, of any age", () => {
    expect(route({ source: "history" })).toEqual(none("history"));
    expect(route({ source: "history", message: { at: NOW - WA_LATE_MESSAGE_MS - 1 } })).toEqual(none("history"));
  });

  it("stays quiet until the quiet period ends", () => {
    expect(route({ chat: { quietUntil: NOW + 1, owner: { bot: "b1", activeAt: NOW } } })).toEqual(none("quiet"));
    expect(route({ chat: { quietUntil: NOW } })).toMatchObject({ bot: "b1" });
  });

  it("does not answer the number itself, a change, a call or an expired message", () => {
    expect(route({ message: { from_me: true } })).toEqual(none("own_message"));
    expect(route({ message: { change: "edit" } })).toEqual(none("changed"));
    expect(route({ message: { change: "delete", text: undefined } })).toEqual(none("changed"));
    expect(route({ message: { kind: "call" } })).toEqual(none("not_a_message"));
    expect(route({ message: { kind: "system" } })).toEqual(none("not_a_message"));
    expect(route({ message: { expires_at: NOW } })).toEqual(none("expired"));
    expect(route({ message: { expires_at: NOW + 1 } })).toMatchObject({ bot: "b1" });
  });

  it("leaves a message that Seira cannot read to the person", () => {
    expect(route({ message: { kind: "unsupported", text: undefined } })).toEqual(none("unreadable", true));
    expect(route({ message: { kind: "unsupported" } })).toEqual(none("unreadable", true));
    expect(route({ message: { kind: "image", text: undefined } })).toEqual(none("unreadable", true));
    expect(route({ message: { kind: "image", text: undefined, media: { mime: "image/png", size: 1 } } })).toMatchObject({ bot: "b1" });
    expect(route({ message: { kind: "image", text: undefined }, chat: { quietUntil: NOW + 1 } })).toEqual(none("quiet"));
  });
});
