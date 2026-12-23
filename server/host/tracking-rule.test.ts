import { rmSync } from "node:fs";
import { setImmediate as nextTick } from "node:timers/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR, type AppConfig } from "../config.ts";
import type { ModelSelection } from "../contracts.ts";
import type { Decider } from "../decider/index.ts";
import { citationAttachment, serializeCitation } from "../../src/lib/citations.ts";
import { Store, type Message } from "../store.ts";
import { setTracked, trackableThread } from "../thread-tracking.ts";
import { ASKS_PER_HOUR, startTrackingRule, trackingChecks, TRACKING_WINDOW_MS, type TrackingFacts, type TrackingRuleDeps } from "./tracking-rule.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "default" });
const READY: AppConfig = { decider: { enabled: true, workersAiToken: "cf_unit_token", workersAiAccountId: "0123456789abcdef0123456789abcdef" } };
const DAY = 24 * 60 * 60_000;
type Answer = Awaited<ReturnType<Decider["yesNo"]>>;
const says = (p: number): Answer => ({ ok: true, provider: "workersai", latencyMs: 5, answers: { type: "yesno", p } });
const FAILED: Answer = { ok: false, reason: "timeout" };

const STEPS = "Please:\n- collect the prices\n- compare them\n- tell me the best one";
const DELIVERABLE = "Write a launch post for the blog";
const BOTH = `${DELIVERABLE}\n- short\n- friendly\n- with a price`;

beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));

function fixture(options: { answer?: () => Promise<Answer>; config?: AppConfig } & Partial<Pick<TrackingRuleDeps, "handedWork" | "automated" | "mayAsk">> = {}) {
  const store = new Store(selection);
  const bot = store.createBot({ name: "Ana" }, { seedMessages: false });
  const mate = store.createBot({ name: "Ben" }, { seedMessages: false });
  const room = store.createGroup("Launch room", [bot.id, mate.id])!;
  const task = store.createTask(bot.id, "Launch", false)!;
  const roomTask = store.createGroupTask(room.id, "Print run", false)!;
  const yesNo = vi.fn(options.answer ?? (async () => says(0.9)));
  let clock = new Date(2027, 0, 11, 8).getTime();
  const stop = startTrackingRule({
    store, decider: { yesNo: yesNo as unknown as Decider["yesNo"] }, config: () => options.config ?? READY, language: () => undefined,
    handedWork: options.handedWork ?? (() => true), automated: options.automated ?? (() => false), mayAsk: options.mayAsk ?? (() => true), now: () => clock,
  });
  const settle = async () => { for (let at = 0; at < 4; at += 1) await nextTick(); };
  const add = async (message: Partial<Message>, threadId = task.threadId) => {
    store.appendMessage(threadId, { at: clock, ...message } as Omit<Message, "id">);
    await settle();
  };
  const from = { botId: bot.id, name: bot.name, color: bot.color };
  return {
    store, bot, mate, room, task, roomTask, yesNo, stop, settle, add, from,
    says: (text: string, more: Partial<Message> = {}, threadId?: string) => add({ role: "user", kind: "text", text, ...more }, threadId),
    at: () => clock,
    pass: (ms: number) => { clock += ms; },
    thread: (threadId = task.threadId) => trackableThread(store, threadId)!,
    dontTrack: (threadId = task.threadId) => {
      setTracked(store, trackableThread(store, threadId)!, true, undefined);
      setTracked(store, trackableThread(store, threadId)!, false, undefined);
    },
    tracked: (threadId = task.threadId) => trackableThread(store, threadId)!.task.tracked === true,
    lines: (threadId = task.threadId) => store.messagesFor(threadId).filter((row) => row.tracking).map((row) => row.tracking),
    sent: { role: "bot", kind: "activity", from, tool: { name: "Sent to Ben", ok: true }, threadRef: { botId: mate.id, threadId: "t-ben", title: "Work" } } satisfies Partial<Message>,
    question: { role: "bot", kind: "options", from, card: { title: "Which plan?", subtitle: "Which plan?", options: ["Pro", "Team"], requestId: "q1", requestType: "question" } } satisfies Partial<Message>,
    file: { role: "bot", kind: "text", text: "Here", attachments: [{ kind: "file", path: "/x/a.pdf", mime: "application/pdf", name: "a.pdf" }] } satisfies Partial<Message>,
    goal: { role: "bot", kind: "goal.run", text: "Working", from, goalRun: { runId: "g1", goal: "Launch", status: "working", coordinatorBotId: bot.id, coordinatorName: "Ana", turnCount: 0, maxTurns: 13, startedAt: 1 } } satisfies Partial<Message>,
  };
}

describe("one strong signal", () => {
  it("marks a deadline at once, with one system line after the message, and asks no model", async () => {
    const f = fixture();
    await f.says("Get the launch ready by Friday.");
    expect(f.tracked()).toBe(true);
    expect(f.store.messagesFor(f.task.threadId).map((row) => row.tracking ?? row.text)).toEqual(["Get the launch ready by Friday.", "tracked"]);
    await f.says("And the post by Monday.");
    expect(f.lines()).toEqual(["tracked"]);
    expect(f.yesNo).not.toHaveBeenCalled();
  });

  it("marks a goal that starts, in a bot's chat and in a room", async () => {
    const f = fixture();
    for (const threadId of [f.task.threadId, f.roomTask.threadId]) {
      await f.says("Plan the launch", { channelMode: "goal" }, threadId);
      expect(f.tracked(threadId)).toBe(false);
      await f.add(f.goal, threadId);
      expect(f.tracked(threadId)).toBe(true);
    }
  });

  it("marks the conversation that hands work to another bot, also with the helper model off", async () => {
    const f = fixture({ config: {}, handedWork: (_from, to) => to === "t-ben" });
    await f.says("Look into the prices");
    await f.add(f.sent);
    expect(f.tracked()).toBe(true);
    await f.says("Look into the prices", {}, f.roomTask.threadId);
    const { threadRef: _thread, ...row } = f.sent;
    await f.add({ ...row, comm: { groupId: f.room.id, threadId: "t-ben", withBotId: f.mate.id, withName: "Ben", withColor: "blue" } }, f.roomTask.threadId);
    expect(f.tracked(f.roomTask.threadId)).toBe(true);
  });

  it("leaves a question for advice, a teammate's result and a bot's own new thread alone", async () => {
    const handedWork = vi.fn(() => false);
    const f = fixture({ handedWork });
    await f.says("Look into the prices");
    await f.add(f.sent);
    expect(handedWork).toHaveBeenCalledExactlyOnceWith(f.task.threadId, "t-ben");
    const result = { ...f.sent, from: { botId: f.mate.id, name: "Ben", color: "blue" } };
    await f.add(result);
    await f.add({ ...result, threadRef: undefined, comm: { groupId: f.room.id, threadId: "t-ben", withBotId: f.mate.id, withName: "Ben", withColor: "blue" } });
    expect(handedWork).toHaveBeenCalledOnce();
    expect(f.tracked()).toBe(false);
    expect(f.yesNo).not.toHaveBeenCalled();
  });
});

describe("two medium signals", () => {
  it("does nothing for one signal of each kind", async () => {
    const f = fixture();
    const alone: Array<(threadId: string) => Promise<void>> = [
      (id) => f.says(STEPS, {}, id),
      (id) => f.says(DELIVERABLE, {}, id),
      async (id) => { await f.says("Compare the plans", {}, id); await f.add(f.file, id); },
      async (id) => { await f.says("Compare the plans", {}, id); await f.add(f.question, id); },
      async (id) => { await f.says("Compare the plans", {}, id); f.pass(DAY); await f.says("Compare them again", {}, id); },
    ];
    for (const say of alone) await say(f.store.createTask(f.bot.id, "One", false)!.threadId);
    expect(f.yesNo).not.toHaveBeenCalled();
  });

  it.each([
    ["steps and a result", async (f: ReturnType<typeof fixture>) => { await f.says(BOTH); }, ["steps", "deliverable"]],
    ["a file and a question", async (f: ReturnType<typeof fixture>) => { await f.says("Compare the plans"); await f.add(f.file); await f.add(f.question); }, ["deliverable", "bot-question"]],
    ["an answered question and steps", async (f: ReturnType<typeof fixture>) => { await f.says("Compare the plans"); await f.add({ ...f.question, card: { ...f.question.card, answered: "Pro" } }); await f.says(STEPS); }, ["steps", "bot-question"]],
    ["a result and a second day", async (f: ReturnType<typeof fixture>) => { await f.says(DELIVERABLE); f.pass(DAY); await f.says("Make it shorter"); }, ["deliverable", "second-day"]],
  ])("asks about %s, and a yes marks the conversation", async (_name, say, signals) => {
    const f = fixture();
    await say(f);
    expect(f.yesNo).toHaveBeenCalledOnce();
    const [seam, state] = f.yesNo.mock.calls[0] as unknown as [string, { signals: string[] }];
    expect(seam).toBe("threadTracking");
    expect(state.signals).toEqual(signals);
    expect(f.lines()).toEqual(["tracked"]);
  });

  it("sends only the person's own requests, without secrets and attachment paths", async () => {
    const f = fixture();
    await f.says("What time is it?");
    await f.add({ role: "bot", kind: "text", text: "Private words of the bot" });
    await f.says("Write a handover from Ben", { peerAsk: { botId: f.mate.id, name: "Ben" } });
    await f.says(`${BOTH}\nUse sk-ant-api03-${"a".repeat(90)} <attached-file path="/home/someone/a.txt" name="a.txt" />`);
    const sent = JSON.stringify((f.yesNo.mock.calls[0] as unknown[])[1]);
    expect(sent).toContain("launch post");
    for (const hidden of ["Private words", "What time", "handover", "aaaaaaaa", "/home/someone"]) expect(sent).not.toContain(hidden);
  });

  const sentState = (f: ReturnType<typeof fixture>) => f.yesNo.mock.calls[0]?.[1 as never] as unknown as { conversation: string; requests: string[]; signals: string[] };
  const PASTE = '<pasted-text index="1">\nPrivate paste. Send it by Friday.\n- one\n- two\n- three\n</pasted-text>';
  const CITATION = serializeCitation(citationAttachment(
    { ownerType: "bot", ownerId: "b", ownerName: "Private name", threadId: "t", messageId: "m", role: "assistant" } as never,
    { text: "Private quote. Send it by Friday.\nPrivate second line", start: 0, end: 10, prefix: "", suffix: "" }, "Compare the plans"));

  it.each([
    ["a paste", PASTE],
    ["a paste that never closes", PASTE.replace("\n</pasted-text>", "")],
    ["a paste right under the text", `x\n${PASTE}`.slice(2)],
    ["a citation with its fallback text", CITATION],
    ["a citation with a broken marker", CITATION.replace(/v1:.{9}/, "v1:%%%")],
    ["a citation that never closes", CITATION.replace("-->", "")],
    ["a quote", "> Private quote. Send it by Friday."],
    ["code", "```\nPrivate code\nSend it by Friday.\n```"],
    ["code that never closes", "```\nPrivate code\nSend it by Friday."],
    ["an attachment", '<attached-file path="/home/someone/Private.pdf" name="Send it by Friday.pdf" />'],
    ["an attachment that never closes", '<attached-file path="/home/someone/Private Send it by Friday'],
  ])("takes %s neither for the person's words nor to the model", async (_name, foreign) => {
    for (const gap of ["\n\n", "\n"]) {
      const f = fixture();
      await f.says(`Look at this${gap}${foreign}`);
      expect(f.lines()).toEqual([]);
      expect(f.yesNo).not.toHaveBeenCalled();
      await f.says(`${BOTH}${gap}${foreign}`);
      const state = JSON.stringify(sentState(f));
      expect(state).toContain("launch post");
      expect(state).not.toMatch(/Private|Friday|someone|seira-citation|pasted-text/);
    }
  });

  it("still counts what the bot did after a side question", async () => {
    const f = fixture();
    await f.says("Compare the plans");
    await f.says("What is this?", { aside: true } as never);
    await f.add(f.file);
    await f.add(f.question);
    expect(f.lines()).toEqual(["tracked"]);
  });

  it("reads the person's comment on a quote", async () => {
    const f = fixture();
    await f.says(`${BOTH}\n\n${CITATION}`);
    expect(sentState(f).requests[0]).toContain("Compare the plans");
  });

  it.each([
    ["a cut attachment tag", '<attached-file path="/home/someone/Sal…'],
    ["a whole attachment tag", '<attached-image path="/a.png" />'],
    ["a paste tag", '<pasted-text index="1">'],
    ["a citation comment", "<!--seira-citation-v1:abc…"],
  ])("sends no title with %s", async (_name, title) => {
    const f = fixture();
    f.store.renameTask(f.bot.id, f.task.threadId, title);
    expect(f.thread().task.title).toBe(title);
    await f.says(BOTH);
    expect(sentState(f).conversation).toBe("");
  });

  it("sends no title that a paste gave the conversation, and no secret in a title", async () => {
    const pasted = fixture();
    pasted.store.renameTask(pasted.bot.id, pasted.task.threadId, "Private paste. Send it by Friday.");
    await pasted.says(PASTE);
    await pasted.says(BOTH);
    expect(sentState(pasted).conversation).toBe("");
    const secret = fixture();
    secret.store.renameTask(secret.bot.id, secret.task.threadId, `Launch with sk-ant-api03-${"a".repeat(90)}`);
    await secret.says(BOTH);
    expect(sentState(secret).conversation).toMatch(/^Launch with /);
    expect(sentState(secret).conversation).not.toContain("aaaaaaaa");
  });

  it("counts and sends only the lines of the person who wrote last, and no title another person can have given", async () => {
    const [owner, guest] = [{ id: "owner", name: "Sam" }, { id: "guest", name: "Sam" }];
    const f = fixture({ mayAsk: (_threadId, person) => person === "owner" });
    await f.says(`${STEPS}\nGuest words`, { sender: guest });
    await f.says(BOTH, { sender: guest });
    expect(f.yesNo).not.toHaveBeenCalled();
    await f.says(DELIVERABLE, { sender: owner });
    expect(f.yesNo).not.toHaveBeenCalled();
    await f.says(STEPS, { sender: owner });
    expect(sentState(f)).toMatchObject({ conversation: "", signals: ["steps", "deliverable"] });
    expect(sentState(f).requests).toHaveLength(2);
    expect(JSON.stringify(sentState(f))).not.toContain("Guest words");
  });

  it("takes only a sure yes, whatever else comes back", async () => {
    for (const p of [0.59, 0, Number.NaN, undefined as unknown as number, "yes" as unknown as number]) {
      const f = fixture({ answer: async () => says(p) });
      await f.says(BOTH);
      expect(f.yesNo).toHaveBeenCalledOnce();
      expect(f.lines(), String(p)).toEqual([]);
    }
  });

  it("leaves the conversation as it is when the model fails, throws or is late, and the message is saved before it is asked", async () => {
    for (const answer of [async () => FAILED, async (): Promise<Answer> => { throw new Error("boom"); }, () => new Promise<Answer>(() => {})]) {
      const f = fixture({ answer });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const saved = f.store.appendMessage(f.task.threadId, { role: "user", kind: "text", text: BOTH, at: f.at() });
      expect(f.yesNo).not.toHaveBeenCalled();
      await f.settle();
      expect(f.yesNo).toHaveBeenCalledOnce();
      expect(f.store.messagesFor(f.task.threadId)).toEqual([saved]);
      warn.mockRestore();
    }
  });

  it("asks nothing with the job off, no key, a bot barred from the helper model, or a private conversation", async () => {
    for (const options of [{ config: {} }, { config: { decider: { ...READY.decider, jobs: { threadTracking: false } } } }, { mayAsk: () => false }]) {
      const f = fixture(options);
      await f.says(BOTH);
      expect(f.yesNo).not.toHaveBeenCalled();
    }
    const f = fixture();
    f.store.patchBot(f.mate.id, { helperModel: false });
    await f.says(BOTH, {}, f.roomTask.threadId);
    expect(f.yesNo).not.toHaveBeenCalled();
    await f.says(BOTH);
    expect(f.yesNo).toHaveBeenCalledOnce();
  });

  it("asks once for the same signals, again for a new one, and again after a week", async () => {
    const f = fixture({ answer: async () => says(0.1) });
    await f.says(BOTH);
    for (let at = 0; at < 5; at += 1) { f.pass(2 * 60 * 60_000); await f.says(BOTH.replace("Write", "Now write")); }
    expect(f.yesNo).toHaveBeenCalledTimes(1);
    await f.add(f.question);
    expect(f.yesNo).toHaveBeenCalledTimes(2);
    await f.says(BOTH);
    expect(f.yesNo).toHaveBeenCalledTimes(2);
    f.pass(TRACKING_WINDOW_MS + DAY);
    await f.says(STEPS);
    expect(f.yesNo, "the old signals are gone").toHaveBeenCalledTimes(2);
    await f.says(BOTH);
    expect(f.yesNo).toHaveBeenCalledTimes(3);
  });

  it("waits an hour before it asks again after a failure, and never asks twice at a time", async () => {
    const f = fixture({ answer: async () => FAILED, handedWork: () => false });
    await f.says(BOTH);
    await f.says(BOTH);
    expect(f.yesNo).toHaveBeenCalledTimes(1);
    f.pass(61 * 60_000);
    await f.add(f.sent);
    expect(f.yesNo, "a question to a teammate is no signal").toHaveBeenCalledTimes(1);
    await f.says(BOTH);
    expect(f.yesNo).toHaveBeenCalledTimes(2);

    const slow = fixture({ answer: () => new Promise<Answer>(() => {}) });
    await slow.says(BOTH);
    await slow.add(slow.question);
    expect(slow.yesNo).toHaveBeenCalledTimes(1);
  });

  it("caps the calls of an hour over all conversations", async () => {
    const f = fixture({ answer: async () => says(0.1) });
    for (let at = 0; at < ASKS_PER_HOUR + 3; at += 1) await f.says(BOTH, {}, f.store.createTask(f.bot.id, `T${at}`, false)!.threadId);
    expect(f.yesNo).toHaveBeenCalledTimes(ASKS_PER_HOUR);
    f.pass(61 * 60_000);
    await f.says(BOTH);
    expect(f.yesNo).toHaveBeenCalledTimes(ASKS_PER_HOUR + 1);
  });
});

describe("what never marks a conversation", () => {
  it("a question with one answer and small talk, over days and with a file and a question from the bot", async () => {
    const f = fixture();
    for (const text of ["Hi!", "What is due by Friday?", "Thanks Ana"]) { await f.says(text); f.pass(DAY); }
    await f.add(f.file);
    await f.add(f.question);
    expect(f.yesNo).not.toHaveBeenCalled();
    expect(f.lines()).toEqual([]);
  });

  it("an automation, a teammate, a todo, an app or the API writing the line, and what the bot does for it", async () => {
    const f = fixture();
    const lines: Array<Partial<Message>> = [{ automated: true }, { peerAsk: { botId: f.mate.id, name: "Ben" } }, { relayed: true }, { via: "api" }, { fromTodo: "todo-1" }, { fromApp: { title: "App" } as never }];
    for (const more of lines) {
      const { threadId } = f.store.createTask(f.bot.id, "Other", false)!;
      await f.says("Compare the plans", {}, threadId);
      await f.says(`${BOTH}\nGet it ready by Friday.`, more, threadId);
      for (const row of [f.sent, f.goal, f.file, f.question]) await f.add(row, threadId);
      expect(f.lines(threadId), JSON.stringify(more)).toEqual([]);
    }
    expect(f.yesNo).not.toHaveBeenCalled();
  });

  it("a side question, a reaction, a setup request and a picture from a tool", async () => {
    const f = fixture();
    const lines: Array<Partial<Message>> = [
      { reaction: { emoji: "👍", messageId: "m1" } as never }, { setupRequest: { id: "s1" } as never },
    ];
    for (const more of lines) {
      const { threadId } = f.store.createTask(f.bot.id, "Other", false)!;
      await f.says(`${BOTH}\nGet it ready by Friday.`, more, threadId);
      expect(f.lines(threadId), JSON.stringify(more)).toEqual([]);
    }
    await f.says(STEPS);
    await f.add({ role: "bot", kind: "text", text: "Look", attachments: [{ kind: "image", path: "/x/a.png", mime: "image/png", fromTool: true }] as never });
    expect(f.yesNo).not.toHaveBeenCalled();
    // A side question is not what the bot answers, so its work is still the automation's.
    const { threadId } = f.store.createTask(f.bot.id, "Side", false)!;
    await f.says("Compare the plans", { automated: true }, threadId);
    await f.says("Compare the plans", { aside: true } as never, threadId);
    await f.add(f.sent, threadId);
    expect(f.lines(threadId)).toEqual([]);
  });

  it("a routine's goal in a room, whose prompt looks like a person's line, once its run is over", async () => {
    const f = fixture({ automated: () => false });
    const { threadId } = f.roomTask;
    await f.says(`${BOTH}\nGet it ready by Friday.`, { channelMode: "goal" }, threadId);
    for (const row of [f.file, f.question, f.sent]) await f.add(row, threadId);
    await f.says("Compare the plans", {}, threadId);
    expect(f.lines(threadId)).toEqual([]);
    expect(f.yesNo).not.toHaveBeenCalled();
  });

  it("a running routine or webhook, also in a chat where the person wrote", async () => {
    const automated = vi.fn(() => true);
    const f = fixture({ automated });
    await f.says("Get it ready by Friday.");
    await f.add(f.goal);
    await f.add(f.sent);
    expect(f.lines()).toEqual([]);
    expect(automated.mock.calls).toEqual([[null, f.task.threadId], [f.bot.id, f.task.threadId], [f.bot.id, f.task.threadId]]);
  });

  it("a routine's own thread, outside work, an API caller's thread and a bot-to-bot channel", async () => {
    const f = fixture();
    for (const patch of [{ routineRunId: "run-1" }, { outside: true as const }, { botApi: true as const }]) {
      const { threadId } = f.store.createTask(f.bot.id, "Closed", false)!;
      f.store.patchTask(f.bot.id, threadId, patch);
      await f.says("Get it ready by Friday.", {}, threadId);
      expect(f.lines(threadId), JSON.stringify(patch)).toEqual([]);
    }
    const dm = f.store.createGroup("Ana and Ben", [f.bot.id, f.mate.id], true)!;
    await f.says("Get it ready by Friday.", {}, dm.threadId);
    expect(f.lines(dm.threadId)).toEqual([]);
  });
});

describe("after a person chose Don't track", () => {
  it("never marks that conversation again, until the person tracks it", async () => {
    const f = fixture();
    f.dontTrack();
    await f.says("Get it ready by Friday.");
    await f.add(f.goal);
    await f.says(BOTH);
    expect(f.tracked()).toBe(false);
    expect(f.yesNo).not.toHaveBeenCalled();
    expect(f.lines()).toEqual(["tracked", "untracked"]);
  });

  it("three times in one chat, asks no more there, but still takes a strong signal; other chats keep both", async () => {
    const f = fixture();
    const decline = () => f.dontTrack(f.store.createTask(f.bot.id, "No", false)!.threadId);
    decline(); decline();
    const { threadId } = f.store.createTask(f.bot.id, "Two so far", false)!;
    await f.says(BOTH, {}, threadId);
    expect(f.tracked(threadId)).toBe(true);
    decline();
    await f.says(BOTH);
    expect(f.yesNo).toHaveBeenCalledOnce();
    expect(f.tracked()).toBe(false);
    await f.says("Get it ready by Friday.");
    expect(f.tracked()).toBe(true);
    await f.says(BOTH, {}, f.roomTask.threadId);
    expect(f.tracked(f.roomTask.threadId)).toBe(true);
  });

  it("while the model is answering, keeps the person's choice", async () => {
    let answer!: (value: Answer) => void;
    const f = fixture({ answer: () => new Promise((resolve) => { answer = resolve; }) });
    await f.says(BOTH);
    expect(f.yesNo).toHaveBeenCalledOnce();
    f.dontTrack();
    answer(says(1));
    await f.settle();
    expect(f.tracked()).toBe(false);
    expect(f.lines()).toEqual(["tracked", "untracked"]);
  });

  it("while the model is answering, takes the third choice in the chat, a mark by hand and the Trash into account", async () => {
    for (const change of ["third", "track", "trash"] as const) {
      let answer!: (value: Answer) => void;
      const f = fixture({ answer: () => new Promise((resolve) => { answer = resolve; }) });
      await f.says(BOTH);
      if (change === "third") for (let at = 0; at < 3; at += 1) f.dontTrack(f.store.createTask(f.bot.id, "No", false)!.threadId);
      else if (change === "track") setTracked(f.store, f.thread(), true, undefined);
      else f.store.trashTasks(f.bot.id, [f.task.threadId]);
      const before = f.store.messagesFor(f.task.threadId).length;
      answer(says(1));
      await f.settle();
      expect(f.store.messagesFor(f.task.threadId), change).toHaveLength(before);
    }
  });
});

describe("the server's checks", () => {
  const facts = (more: Partial<TrackingFacts> = {}) => trackingChecks({
    shared: false, guestDriven: () => false, guest: () => false, unattended: () => false, routineRun: () => null, handoffs: () => [], ...more,
  });

  it("lets nothing out on a shared server, in a guest's conversation or for a guest's line", () => {
    expect(facts().mayAsk("t", "p")).toBe(true);
    expect(facts({ shared: true }).mayAsk("t", "p")).toBe(false);
    expect(facts({ guestDriven: (id) => id === "t" }).mayAsk("t", "p")).toBe(false);
    expect(facts({ guest: (id) => id === "p" }).mayAsk("t", "p")).toBe(false);
    expect(facts({ guest: (id) => id === undefined }).mayAsk("t", undefined)).toBe(false);
  });

  it("sees an unattended bot and a routine's run that is not over", () => {
    expect(facts().automated("b", "t")).toBe(false);
    expect(facts({ unattended: (bot, id) => bot === "b" && id === "t" }).automated("b", "t")).toBe(true);
    for (const [status, automated] of [["running", true], ["waiting", true], ["completed", false]] as const) {
      expect(facts({ routineRun: () => ({ status }) }).automated("b", "t")).toBe(automated);
    }
  });

  it("counts only real work handed to that conversation", () => {
    const handed = (node: object) => facts({ handoffs: () => [{ threadId: "to", mode: "work", ...node }] }).handedWork("from", "to");
    expect(handed({})).toBe(true);
    for (const node of [{ threadId: "other" }, { mode: "consult" }, { statusOnly: true }]) expect(handed(node)).toBe(false);
  });
});

it("stops when asked", async () => {
  const f = fixture();
  f.stop();
  await f.says("Get it ready by Friday.");
  expect(f.lines()).toEqual([]);
});
