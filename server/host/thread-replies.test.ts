import { beforeEach, describe, expect, it } from "vitest";

import type { Notification } from "../../shared/notification.ts";
import { personWait } from "../../shared/person-wait.ts";
import type { BotRecord, GroupRecord, Message, StoreChange } from "../store.ts";
import { createThreadReplies } from "./thread-replies.ts";

const ADA = "ada", BEN = "ben", CLEO = "cleo";
const scout = { id: "scout", name: "Scout", threadId: "scout-main", avatarUrl: "/api/attachments/scout.png" } as BotRecord;
const atlas = { id: "atlas", name: "Atlas", threadId: "atlas-main" } as BotRecord;

function world() {
  const lines: Message[] = [];
  const bots = new Map([[scout.id, scout], [atlas.id, atlas]]);
  const room = { id: "room", name: "Launch", threadId: "room-thread", memberIds: ["scout", "atlas"] } as GroupRecord;
  const sent: Notification[] = [];
  const hidden = new Set<string>(), hiddenBots = new Set<string>(), gone = new Set<string>();
  const asks = new Set<string>(), reads = { count: 0 };
  let listener: (change: StoreChange) => void = () => {};
  let made = 0;
  const replies = createThreadReplies({
    store: {
      activePath: () => lines, bot: (id: string) => bots.get(id) ?? null, groupByThread: (threadId: string) => (threadId === room.threadId ? room : null),
      onChange: (run: (change: StoreChange) => void) => { listener = run; return () => { listener = () => {}; }; },
    } as unknown as Parameters<typeof createThreadReplies>[0]["store"],
    nameOf: (_threadId, line) => line.sender?.name ?? "User",
    people: () => {
      reads.count += 1;
      return { ofLine: (line) => line.sender?.id ?? null, view: (person) => (gone.has(person) ? null : { thread: () => !hidden.has(person), bot: (id) => !hiddenBots.has(id) }) };
    },
    tagged: (person, texts) => texts.some((text) => text.toLowerCase().includes(`@${person}`)),
    asked: (person) => asks.has(person),
    notify: (one) => { sent.push(one); },
  });
  const add = (line: Partial<Message>, threadId = room.threadId): Message => {
    const full = { id: `m${++made}`, at: made, role: "user", kind: "text", ...line } as Message;
    lines.push(full);
    listener({ type: "message", threadId, message: full } as StoreChange);
    return full;
  };
  return {
    lines, bots, room, sent, hidden, hiddenBots, gone, asks, reads, replies, add,
    said: (person: string, text: string, threadRootId?: string, extra: Partial<Message> = {}) =>
      add({ text, sender: { id: person, name: person[0]!.toUpperCase() + person.slice(1) }, ...(threadRootId ? { threadRootId } : {}), ...extra }),
    asking: (bot: BotRecord, extra: Partial<Message> = {}) => {
      const card = add({ role: "bot", kind: "options", from: { botId: bot.id, name: bot.name, color: "blue" }, card: { requestId: `r${made}`, title: "Which one?", tool: "ask", options: [], questions: [] }, ...extra } as unknown as Partial<Message>);
      expect(personWait(card)).not.toBeNull();
      return card;
    },
    answered: (bot: BotRecord, text: string, threadRootId?: string, extra: Partial<Message> = {}, startedAt?: number) => {
      const turnId = `turn-${made + 1}`;
      const line = add({ role: "bot", text, turnId, turnTerminal: true, from: { botId: bot.id, name: bot.name, color: "blue" }, ...(threadRootId ? { threadRootId } : {}), ...extra });
      replies.turnEnded(room.threadId, turnId, bot, startedAt);
      return line;
    },
    toWhom: () => sent.map((one) => one.forPerson).sort(),
  };
}

let w: ReturnType<typeof world>;
beforeEach(() => { w = world(); });

describe("who hears of a reply in a thread", () => {
  it("is the author and everyone who replied, once each, and never the one who wrote it", () => {
    const root = w.said(ADA, "Who has the numbers?");
    w.said(BEN, "I do.", root.id);
    expect(w.toWhom()).toEqual([ADA]);
    w.said(BEN, "Nearly.", root.id);
    w.sent.length = 0;
    w.said(CLEO, "Send them, please.", root.id);
    expect(w.toWhom()).toEqual([ADA, BEN]);
    expect(w.sent[0]).toEqual({
      kind: "thread-reply", botId: "scout", botName: "Scout", threadId: "room-thread", groupId: "room", threadRootId: root.id,
      forPerson: ADA, fromPerson: "Cleo", title: "Cleo replied in a thread in Launch", body: "Send them, please.",
    });
  });

  it("is everyone in the thread for a bot's final answer, under the bot's name", () => {
    const root = w.said(ADA, "Who has the numbers?");
    w.said(BEN, "@Scout do you?", root.id);
    w.sent.length = 0;
    w.answered(scout, "They are **in**.", root.id);
    expect(w.toWhom()).toEqual([ADA, BEN]);
    expect(w.sent[0]).toMatchObject({ botId: "scout", title: "Scout replied in a thread in Launch", body: "They are in.", avatarUrl: scout.avatarUrl });
    expect(w.sent[0]).not.toHaveProperty("fromPerson");
  });

  it("is nobody for a message or an answer outside a thread, or for another room's", () => {
    const root = w.said(ADA, "Hello.");
    w.said(BEN, "Hi.");
    w.answered(scout, "Hello, both.");
    w.add({ text: "Elsewhere", threadRootId: root.id, sender: { id: BEN, name: "Ben" } }, "other-thread");
    expect(w.sent).toEqual([]);
  });

  it("is one notification for a reply that is also sent to the group chat", () => {
    const root = w.said(ADA, "Ready?");
    w.said(BEN, "Ready.", root.id, { alsoInRoom: true });
    expect(w.toWhom()).toEqual([ADA]);
  });

  it("is the people who joined a thread that a bot's message started", () => {
    const root = w.answered(atlas, "The build is green.");
    w.said(ADA, "Good.", root.id);
    expect(w.sent).toEqual([]);
    w.said(BEN, "Ship it.", root.id);
    expect(w.sent).toMatchObject([{ forPerson: ADA, botId: "atlas" }]);
  });
});

describe("what does not count as a reply", () => {
  it("is a tool step, a digest, an error, a stopped or passed turn", () => {
    const root = w.said(ADA, "Go.");
    const from = { botId: "scout", name: "Scout", color: "blue" } as const;
    w.add({ role: "bot", kind: "activity", threadRootId: root.id, from, turnId: "t", tool: { name: "Read", ok: true } });
    w.add({ role: "bot", kind: "digest", threadRootId: root.id, from, turnId: "t" } as Partial<Message>);
    w.add({ role: "bot", text: "I will look first.", threadRootId: root.id, from, turnId: "t" });
    w.replies.turnEnded("room-thread", "t", scout);
    w.replies.turnEnded("room-thread", undefined, scout);
    w.answered(scout, "(pass)", root.id);
    expect(w.sent).toEqual([]);
  });

  it("is a line that a bot, the API or an automation wrote, and none of them joins the thread", () => {
    const root = w.said(ADA, "Go.");
    w.said(BEN, "From the API.", root.id, { via: "api" });
    w.said(BEN, "From another bot.", root.id, { peerAsk: { botId: "atlas", name: "Atlas" } } as Partial<Message>);
    expect(w.sent).toEqual([]);
    w.answered(scout, "Done.", root.id);
    expect(w.toWhom()).toEqual([ADA]);
  });
});

describe("when it stays quiet", () => {
  it("leaves out a person the reply tags by name", () => {
    const root = w.said(ADA, "Go.");
    w.said(CLEO, "Wait.", root.id);
    w.sent.length = 0;
    w.said(BEN, "@Ada look at this.", root.id);
    expect(w.toWhom()).toEqual([CLEO]);
    w.sent.length = 0;
    w.answered(scout, "@ada it is done.", root.id);
    expect(w.toWhom()).toEqual([BEN, CLEO]);
  });

  it("leaves out the person whom a question of the same turn waits for, also when someone writes before the turn ends", () => {
    const root = w.said(ADA, "@Scout go.");
    w.said(BEN, "Go on.", root.id);
    w.asks.add(ADA);
    const card = w.asking(scout);
    w.said(BEN, "I am here too.", root.id);
    w.sent.length = 0;
    w.answered(scout, "I need one answer first.", root.id, {}, card.at);
    expect(w.toWhom()).toEqual([BEN]);
  });

  it("knows a question of the turn by the turn's id too", () => {
    const root = w.said(ADA, "@Scout go.");
    w.asks.add(ADA);
    w.asking(scout, { turnId: "t1" });
    w.answered(scout, "I need one answer first.", root.id, { turnId: "t1" });
    w.replies.turnEnded("room-thread", "t1", scout);
    expect(w.sent).toEqual([]);
  });

  it("is not silenced by an older open question, or by another bot's", () => {
    w.asks.add(ADA);
    w.asking(scout);
    const root = w.said(ADA, "@Scout something else.");
    const other = w.asking(atlas);
    w.answered(scout, "Here it is.", root.id, {}, other.at);
    expect(w.toWhom()).toEqual([ADA]);
  });

  it("leaves out a person whom an earlier line of the same turn tags", () => {
    const root = w.said(ADA, "@Scout go.");
    w.said(BEN, "Go on.", root.id);
    w.sent.length = 0;
    w.add({ role: "bot", text: "@ada this is for you.", turnId: "t1", threadRootId: root.id, from: { botId: "scout", name: "Scout", color: "blue" } });
    w.answered(scout, "That is all.", root.id, { turnId: "t1" });
    w.replies.turnEnded("room-thread", "t1", scout);
    expect(w.toWhom()).toEqual([BEN]);
  });

  it("never names a hidden bot for a person's reply", () => {
    w.bots.set("scout", { ...scout, hidden: true } as BotRecord);
    const root = w.said(ADA, "Go.");
    w.said(BEN, "Going.", root.id);
    expect(w.sent).toMatchObject([{ botId: "atlas" }]);
    w.bots.set("atlas", { ...atlas, hidden: true } as BotRecord);
    w.said(BEN, "Gone.", root.id);
    expect(w.sent).toHaveLength(1);
  });

  it("reads who is here once for a reply", () => {
    const root = w.said(ADA, "Go.");
    for (const person of [BEN, CLEO, BEN, CLEO]) w.said(person, "Yes.", root.id);
    w.reads.count = 0;
    w.said(BEN, "Now.", root.id);
    expect(w.reads.count).toBe(1);
  });

  it("asks who may see the group chat as it is sent", () => {
    const root = w.said(ADA, "Go.");
    w.said(CLEO, "Going.", root.id);
    w.sent.length = 0;
    w.hidden.add(ADA);
    w.gone.add(CLEO);
    w.said(BEN, "Private now.", root.id);
    w.answered(scout, "Also private.", root.id);
    expect(w.toWhom()).toEqual([BEN]);
    w.hidden.clear();
    w.said(BEN, "Open again.", root.id);
    expect(w.sent.at(-1)).toMatchObject({ forPerson: ADA, body: "Open again." });
  });

  it("names only a bot that the person may see, and tells them nothing when there is none", () => {
    const root = w.said(ADA, "Go.");
    w.hiddenBots.add("scout");
    w.said(BEN, "Going.", root.id);
    expect(w.sent).toMatchObject([{ botId: "atlas" }]);
    w.answered(scout, "From a bot Ada may not see.", root.id);
    w.hiddenBots.add("atlas");
    w.said(BEN, "Gone.", root.id);
    expect(w.sent).toHaveLength(1);
  });

  it("follows the bot's own notification switch for its answers only", () => {
    const quiet = { ...scout, notifications: false } as BotRecord;
    w.bots.set("scout", quiet);
    const root = w.said(ADA, "Go.");
    w.answered(quiet, "Done.", root.id);
    expect(w.sent).toEqual([]);
    w.said(BEN, "Thanks.", root.id);
    expect(w.toWhom()).toEqual([ADA]);
  });

  it("is silent in a direct chat between bots", () => {
    (w.room as { dm?: boolean }).dm = true;
    const root = w.said(ADA, "Go.");
    w.said(BEN, "Going.", root.id);
    expect(w.sent).toEqual([]);
  });
});

describe("the words", () => {
  it("name a file and never its path", () => {
    const root = w.said(ADA, "Go.");
    w.said(BEN, 'Here it is.\n\n<attached-file path="/srv/uploads/plan.pdf" name="plan.pdf" />', root.id);
    w.said(BEN, '<attached-image path="/srv/uploads/a1.png" name="chart.png" />', root.id);
    expect(w.sent.map((one) => one.body)).toEqual(["Here it is.", "chart.png"]);
  });
});

it("tells the thread of an answer that a bot in another place gave", () => {
  const root = w.said(ADA, "Go.");
  const line = w.add({ role: "bot", text: "From my Mac.", threadRootId: root.id, from: { botId: "atlas", name: "Atlas", color: "blue" } });
  w.replies.posted("room-thread", line.id);
  expect(w.sent).toMatchObject([{ forPerson: ADA, botId: "atlas", body: "From my Mac." }]);
});
