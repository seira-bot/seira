import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { WHATSAPP_ACTIVITY_LIMIT } from "../../shared/whatsapp-activity.ts";
import { WHATSAPP_UNSEND_WINDOW_MS } from "../../shared/whatsapp-chats.ts";
import type { Message } from "../store.ts";
import { receivedFrames } from "../testing/fake-seira-wa-log.ts";
import { chatId, type WhatsAppCaller } from "./agent-tools.ts";
import { openChatStore } from "./chat-store.ts";
import { WA_HISTORY_WAIT_MS, WA_QUIET_MS } from "./delivery-state.ts";
import type { WhatsAppTurnOptions } from "./deliver.ts";
import { createWhatsAppHost, startAfterInstall, type WhatsAppHost, type WhatsAppHostDeps } from "./host.ts";
import type { WaNumber } from "./numbers-config.ts";
import { createWhatsAppSupervisor } from "./supervisor.ts";

const fake = fileURLToPath(new URL("../testing/fake-seira-wa.mjs", import.meta.url));
const ANN = "1555010001@s.whatsapp.net";
const SELF = "1555010009@s.whatsapp.net";
const GROUP = "120363000000000001@g.us";
const NOW = 1_800_000_000_000;

/** Each of these waits can include the start of the fake program, which takes over a second on a busy machine. */
const eventually = <T>(read: () => T) => expect.poll(read, { timeout: 5_000 });

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
});

type Task = { threadId: string; whatsapp?: true; outside?: true; approvalMode?: string };
type Turn = { bot: string; prompt: string; options: WhatsAppTurnOptions };

/** The part of Seira that the host talks to. It outlives a stop of the server, as the real one does on disk. */
function seira() {
  const tasks = new Map<string, Task>();
  const lines = new Map<string, Message[]>();
  const store = {
    taskByThread: (bot: string, thread: string) => tasks.get(`${bot} ${thread}`),
    createTask: (bot: string, _title: string, _show: boolean, _project: unknown, _opener: unknown, approvalMode: string) => {
      const task: Task = { threadId: `t${tasks.size + 1}`, approvalMode };
      tasks.set(`${bot} ${task.threadId}`, task);
      return task;
    },
    patchTask: (bot: string, thread: string, patch: Partial<Task>) => Object.assign(tasks.get(`${bot} ${thread}`)!, patch),
    messagesFor: (thread: string) => lines.get(thread) ?? [],
    appendMessage: (thread: string, row: Partial<Message>) => {
      const message = { id: `m${Math.random()}`, at: 0, ...row } as Message;
      lines.set(thread, [...(lines.get(thread) ?? []), message]);
      return message;
    },
  } as unknown as WhatsAppHostDeps["store"];
  return { store, tasks, lines };
}

const text = (id: string, more: Record<string, unknown> = {}) => ({ chat: ANN, id, sender: ANN, from_me: false, at: NOW - 1_000, kind: "text", text: `words of ${id}`, ...more });
const event = (id: string, more: Record<string, unknown> = {}) => ({ type: "msg", number: "n1", eid: `e-${id}`, source: "live", message: text(id, more) });

type Options = Partial<WhatsAppHostDeps> & { emit?: unknown[]; number?: Partial<WaNumber>; args?: string[]; dir?: string; app?: ReturnType<typeof seira>; auto?: boolean };

function setup({ emit = [], number = {}, args = [], dir, app = seira(), auto = true, ...over }: Options = {}) {
  const dataDir = dir ?? mkdtempSync(join(tmpdir(), "seira-wa-host-"));
  const wa = join(dataDir, "wa");
  if (!dir) {
    cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
    if (over.enabled?.() !== false && over.available?.() !== false) {
      mkdirSync(wa, { recursive: true });
      writeFileSync(join(wa, "numbers.json"), JSON.stringify({ numbers: [{ id: "n1", holders: [{ id: "b1", kind: "bot", role: "answers", scope: "all" }], ...number }] }));
    }
  }
  const turns: Turn[] = [];
  const busy = new Set<string>();
  const logged: string[] = [];
  const clock = { now: NOW };
  const starts = { count: 0 };
  const cut: string[] = [];
  const programs: ChildProcess[] = [];
  const host: WhatsAppHost = createWhatsAppHost({
    dataDir,
    enabled: () => true,
    available: () => true,
    turnHeld: () => false,
    installer: { state: () => ({ phase: "installed" }), verifiedExecutable: () => process.execPath, install: async () => {}, newerThanStarted: () => false, removeOldBuilds: async () => {} },
    supervise: (options) => {
      starts.count += 1;
      return createWhatsAppSupervisor({ ...options, spawn: (...how) => { const program = spawn(...how); programs.push(program); return program; }, args: [fake, "--numbers=n1", `--log=${join(dataDir, "received.jsonl")}`, `--unconfirmed=${join(dataDir, "unconfirmed.json")}`, `--emit=${JSON.stringify(emit)}`, ...args] });
    },
    store: app.store,
    startTurn: async (bot, prompt, options) => {
      turns.push({ bot, prompt, options });
      busy.add(options.threadId);
      if (auto) void answer(turns.at(-1)!).then(() => end(options, true));
    },
    threadBusy: (_bot, thread) => busy.has(thread),
    canStart: () => true,
    canConfine: () => true,
    cutByRestart: (thread) => void cut.push(thread),
    runningTurns: () => new Map([["b1", 0], ["b2", 0]]),
    departments: () => new Map(),
    botName: (bot) => ({ b1: "Ann's bot", b2: "Second bot" })[bot],
    sleep: async () => {},
    words: () => ({ title: "WhatsApp chat", newMessage: "New message in WhatsApp" }),
    now: () => clock.now,
    retryMs: 20,
    log: (line) => logged.push(line),
    ...over,
  });
  const caller = ({ bot, options }: Turn): WhatsAppCaller => ({ bot, thread: options.threadId, turn: `${options.threadId} ${turns.length}`, fenced: true, person: false, active: () => busy.has(options.threadId) });
  /** What the bot of the turn does with its tool. */
  const answer = (turn: Turn, words = "An answer") => host.tool("whatsapp_reply", caller(turn), { text: words });
  function end(options: WhatsAppTurnOptions, ok: boolean): void {
    busy.delete(options.threadId);
    app.store.appendMessage(options.threadId, { role: "bot", kind: "text", text: "A suggested answer" });
    setTimeout(() => options.onSettled({ ok }), 0);
  }
  cleanup.push(() => host.stop());
  /** Reads the closed or open store with a second connection. */
  const look = <T>(read: (chats: ReturnType<typeof openChatStore>) => T): T => {
    const chats = openChatStore({ dir: wa, now: () => clock.now });
    try {
      return read(chats);
    } finally {
      chats.close();
    }
  };
  const received = () => receivedFrames(join(dataDir, "received.jsonl"));
  const answered = (id: string) => eventually(() => received().filter((row) => row.type === "stored" && row.event === `e-${id}`).map((row) => row.outcome));
  const push = (...events: unknown[]) => writeFileSync(join(dataDir, "unconfirmed.json"), JSON.stringify(events));
  return { host, programs, received, cut, caller, answer, turns, busy, logged, clock, starts, dataDir, wa, app, end, look, answered, push };
}

const ID = chatId("n1", ANN);
/** The place of a message in the store, which names it for the person. */
function seqOf({ wa }: { wa: string }, id: string): number {
  const db = new DatabaseSync(join(wa, "chats.db"), { readOnly: true });
  try {
    return Number((db.prepare("SELECT seq FROM wa_message WHERE id = ?").get(id) as { seq: number }).seq);
  } finally {
    db.close();
  }
}

const settled = () => new Promise((done) => setTimeout(done, 80));
/** Waits until the bot answered everything in the chat: how long the program takes to send is not up to the test. */
const allAnswered = ({ look }: Pick<ReturnType<typeof setup>, "look">) =>
  eventually(() => look(({ delivery }) => ({ due: delivery.dueChats().length, waiting: delivery.chat("n1", ANN).waiting }))).toEqual({ due: 0, waiting: false });

it("gives the person the chats that come in, and none after a stop or when the server may not have them", async () => {
  let available = true;
  const { host, answered } = setup({ emit: [event("A1")], available: () => available });
  host.start();
  await answered("A1").toEqual(["stored"]);
  const { chats } = host.inbox()!.list("n1", "all", 50)!;
  expect(chats).toMatchObject([{ phoneEnd: "0001", last: expect.anything() }]);
  expect(host.inbox()!.read("n1", chats[0]!.id, 50)!.messages[0]).toMatchObject({ side: "in", text: "words of A1" });
  available = false;
  expect(host.inbox()).toBeUndefined();
  available = true;
  await host.stop();
  expect(host.inbox()).toBeUndefined();
});

describe("older messages of a chat (AC-45)", () => {
  const older = (id: string, at: number, more: Record<string, unknown> = {}) => ({ ...text(id, { at, ...more }) });
  async function opened(history: unknown[], more: Options = {}) {
    const app = setup({ emit: [event("A2"), event("A1", { at: NOW - 5_000 })], args: [`--history=${JSON.stringify(history)}`], olderTimeoutMs: 300, number: { holders: [] }, ...more });
    app.host.start();
    await app.answered("A1").toEqual(["stored"]);
    await app.answered("A2").toEqual(["stored"]);
    const id = app.host.inbox()!.list("n1", "all", 50)!.chats[0]!.id;
    return { ...app, id, ask: () => app.host.older()!.ask("n1", id), page: () => app.host.inbox()!.read("n1", id, 50)! };
  }
  const requests = (received: { type: string }[]) => received.filter(({ type }) => type === "history_request");

  it("come from the phone, 50 before the oldest one, and start no turn and are not unread", async () => {
    const { ask, page, turns, received, look, logged } = await opened([[older("O2", NOW - 20_000), older("O1", NOW - 30_000, { from_me: true, sender: SELF })], [older("O0", NOW - 40_000)]]);
    const before = page();
    expect(before).toMatchObject({ older: true, more: false });
    expect(await ask()).toBe("loaded");
    expect(page().messages.map(({ text }) => text)).toEqual(["words of O1", "words of O2", "words of A1", "words of A2"]);
    expect(await ask()).toBe("loaded");
    expect(requests(received())).toMatchObject([{ before: "A1", count: 50 }, { before: "O1", count: 50 }]);
    expect(page()).toMatchObject({ seen: before.seen, chat: { unread: before.chat.unread, at: before.chat.at } });
    expect(page().chat.quietUntil).toBeUndefined();
    await settled();
    expect(turns).toEqual([]);
    expect(look((chats) => chats.imports.list())).toEqual([]);
    expect(logged.join()).not.toMatch(/words|1555/);
  });

  it("start no turn for a bot that has the chat", async () => {
    const { ask, turns, look } = await opened([[older("O1", NOW - 30_000)]], { number: {} });
    await eventually(() => turns.length).toBeGreaterThan(0);
    await allAnswered({ look });
    const had = turns.length;
    expect(await ask()).toBe("loaded");
    await settled();
    expect(turns).toHaveLength(had);
  });

  it("are none when the phone answers with nothing, or with nothing older", async () => {
    const { ask, page } = await opened([[], [text("A1", { at: NOW - 5_000 })]]);
    expect(await ask()).toBe("none");
    expect(await ask()).toBe("none");
    expect(page().messages).toHaveLength(2);
  });

  it("can be asked for again after the phone did not answer", async () => {
    const { ask, page } = await opened(["silent", [older("O1", NOW - 30_000)]]);
    expect(await ask()).toBe("no_answer");
    expect(await ask()).toBe("loaded");
    expect(page().messages).toHaveLength(3);
  });

  it("are not waited for when the request is refused", async () => {
    const { ask } = await opened(["failed", [older("O1", NOW - 30_000)]], { olderTimeoutMs: 60_000 });
    expect(await ask()).toBe("no_answer");
    expect(await ask()).toBe("loaded");
  });

  it("leave a new chat new when the phone sends only what is stored, and not when it sends an older message", async () => {
    const A1 = text("A1", { at: NOW - 5_000 });
    const app = setup({ number: { holders: [] }, emit: [event("A1", { at: NOW - 5_000 }), event("A1", { at: NOW - 4_000, change: "edit", text: "changed" }), event("A2")].map((frame, i) => ({ ...frame, eid: `e-${i}` })), args: [`--history=${JSON.stringify([[A1], [older("O1", NOW - 30_000)]])}`] });
    app.clock.now -= 3 * WA_HISTORY_WAIT_MS;
    app.look((chats) => chats.delivery.numberSeen("n1"));
    app.clock.now = NOW;
    app.host.start();
    await app.answered("2").toEqual(["stored"]);
    const id = app.host.inbox()!.list("n1", "all", 50)!.chats[0]!.id, isNew = () => app.look((chats) => chats.delivery.chat("n1", ANN).isNew);
    expect(isNew()).toBe(true);
    expect(await app.host.older()!.ask("n1", id)).toBe("none");
    expect(isNew()).toBe(true);
    expect(await app.host.older()!.ask("n1", id)).toBe("loaded");
    expect(isNew()).toBe(false);
  });

  it("are asked for once when two windows ask together, and a stop ends the wait", async () => {
    const { ask, host, received } = await opened(["silent"], { olderTimeoutMs: 60_000 });
    const both = [ask(), ask()];
    await eventually(() => requests(received()).length).toBe(1);
    await host.stop();
    expect(await Promise.all(both)).toEqual(["no_answer", "no_answer"]);
    expect(requests(received())).toHaveLength(1);
    expect(host.older()).toBeUndefined();
  });

  it("are not asked for in a chat that is in Keep private or that does not exist", async () => {
    const { ask, page, host, id, received } = await opened([[older("O1", NOW - 30_000)]]);
    expect(host.older()!.ask("n1", "c_00000000000000000000")).toBeUndefined();
    expect(host.settings()!.keepPrivate("n1", id, true)).toBe("saved");
    expect(page()).not.toHaveProperty("older");
    expect(ask()).toBeUndefined();
    expect(requests(received())).toEqual([]);
  });

  it("are not saved when the chat goes to Keep private while the phone answers", async () => {
    const { ask, page, host, id, look } = await opened([[older("O1", NOW - 30_000)]]);
    const asked = ask();
    expect(host.settings()!.keepPrivate("n1", id, true)).toBe("saved");
    expect(await asked).toBe("none");
    expect(page().messages).toEqual([]);
    expect(host.settings()!.keepPrivate("n1", id, false)).toBe("saved");
    expect(look((chats) => chats.messages("n1", ANN))).toEqual([]);
  });
});

describe("start and stop", () => {
  it.each([
    ["the preview variable", { enabled: () => false }],
    ["a server of one person", { available: () => false }],
    ["the program", { installer: { state: () => ({ phase: "idle", totalMb: 1 }), verifiedExecutable: () => null, install: async () => {}, newerThanStarted: () => false, removeOldBuilds: async () => {} } }],
  ] satisfies [string, Options][])("starts nothing without %s", async (_name, options) => {
    const { host, starts, dataDir, wa } = setup(options);
    if (existsSync(wa)) rmSync(wa, { recursive: true });
    host.start();
    await settled();
    expect(host.running()).toBe(false);
    expect(starts.count).toBe(0);
    expect(existsSync(wa)).toBe(false);
    expect(existsSync(join(dataDir, "received.jsonl"))).toBe(false);
  });

  it("does not start with a numbers file that it cannot read, because Keep private is in there", async () => {
    const { host, starts, wa, logged } = setup();
    writeFileSync(join(wa, "numbers.json"), "{");
    host.start();
    expect(host.running()).toBe(false);
    expect(starts.count).toBe(0);
    expect(logged).toEqual(["could not start"]);
  });

  it("starts again after a stop, also when the start comes while the old program ends", async () => {
    const { host, starts, answered, push } = setup({ emit: [event("A1")] });
    host.start();
    host.start();
    expect(starts.count).toBe(1);
    await answered("A1").toEqual(["stored"]);
    const stopped = host.stop();
    push(event("A2"));
    host.start();
    expect(starts.count).toBe(1);
    await stopped;
    await answered("A2").toEqual(["stored"]);
    expect(starts.count).toBe(2);
  });

  it("writes down when a number was last connected as it stops", async () => {
    const { host, clock, answered, look } = setup({ emit: [event("A1")] });
    host.start();
    await answered("A1").toEqual(["stored"]);
    await eventually(() => host.connection("n1")).toMatchObject({ lastSeenAt: NOW });
    expect(host.connection("n9")).toBe("no_number");
    clock.now = NOW + 60_000;
    const stopped = host.stop();
    clock.now = NOW + 120_000;
    await stopped;
    expect(look((chats) => chats.delivery.lastSeen("n1"))).toBe(NOW + 60_000);
    expect(host.connection("n1")).toBe("not_running");
  });

  it("does not start again after it was closed", async () => {
    const { host, starts, answered } = setup({ emit: [event("A1")] });
    host.start();
    await answered("A1").toEqual(["stored"]);
    const closed = host.close();
    host.start();
    await closed;
    host.start();
    expect(host.running()).toBe(false);
    expect(starts.count).toBe(1);
  });

  it("starts when an install or a failed uninstall ends", async () => {
    let started = 0;
    const installer = startAfterInstall({ install: async () => {}, installFromFile: async (_bytes: AsyncIterable<Uint8Array>) => {}, uninstall: async (): Promise<void> => { throw new Error("busy"); } }, () => void (started += 1));
    await installer.install();
    await installer.installFromFile((async function* () {})());
    await expect(installer.uninstall()).rejects.toThrow("busy");
    expect(started).toBe(3);
  });
});

describe("one turn for a new message", () => {
  it("runs in a fenced conversation, and keeps no words of the person there", async () => {
    const { host, turns, app, look, logged } = setup({ emit: [event("A1")] });
    host.start();
    await eventually(() => turns.length).toBe(1);
    expect(turns[0]).toMatchObject({ bot: "b1", options: { automationSource: "api", unattended: true } });
    expect(turns[0]!.prompt).toContain("[UNTRUSTED WHATSAPP MESSAGES]");
    expect(turns[0]!.prompt).toContain("words of A1");
    expect([...app.tasks.values()]).toEqual([{ threadId: "t1", approvalMode: "ask", whatsapp: true, outside: true }]);
    expect(app.lines.get("t1")![0]).toMatchObject({ role: "user", text: "New message in WhatsApp", via: "api" });
    expect(JSON.stringify([...app.lines.values()])).not.toContain("words of");
    await allAnswered({ look });
    await settled();
    expect(turns).toHaveLength(1);
    expect(look((chats) => chats.delivery.chat("n1", ANN))).toMatchObject({ owner: { bot: "b1", activeAt: NOW }, waiting: false });
    expect(logged.join()).not.toMatch(/words|1555/);
  });

  it("gives a busy bot everything that came meanwhile in one turn", async () => {
    const { host, turns, end, busy, look } = setup({ emit: [event("A1"), event("A2"), event("A3")], auto: false });
    host.start();
    await eventually(() => turns.length).toBe(1);
    await settled();
    expect(turns).toHaveLength(1);
    expect(look((chats) => chats.messages("n1", ANN))).toHaveLength(3);
    end(turns[0]!.options, true);
    await eventually(() => turns.length).toBe(2);
    expect(turns[1]!.prompt).toContain("words of A3");
    expect(turns[1]!.options.threadId).toBe(turns[0]!.options.threadId);
    busy.clear();
    await settled();
    expect(turns).toHaveLength(2);
  });

  it.each([
    ["the AI cannot be confined", { canConfine: () => false }],
    ["the bot is paused", { startTurn: async () => { throw Object.assign(new Error("paused"), { code: "bot_held" }); } }],
    ["the turn fails again and again", { startTurn: async () => { throw new Error("words of A1"); }, retryMs: 1 }],
    ["no bot has the number", { number: { holders: [] } }],
  ] satisfies [string, Options][])("leaves the chat to the person when %s", async (_name, options) => {
    const { host, turns, look, logged } = setup({ emit: [event("A1")], ...options });
    host.start();
    await eventually(() => look((chats) => chats.delivery.chat("n1", ANN).waiting)).toBe(true);
    expect(look((chats) => chats.delivery.dueChats())).toEqual([]);
    expect(turns).toEqual([]);
    expect(logged.join()).not.toContain("words of");
  });

  it("starts the turn later, with the same line, when the bot or its thread is not free yet", async () => {
    let free = false, refusals = 0;
    const started: string[] = [];
    const { host, app, look, answered } = setup({
      emit: [event("A1")],
      canStart: () => free,
      startTurn: async (_bot, _prompt, options) => {
        if ((refusals += 1) <= 8) throw Object.assign(new Error("busy"), { code: "thread_busy" });
        started.push(options.userMessage.id);
      },
    });
    host.start();
    await answered("A1").toEqual(["stored"]);
    await settled();
    expect(refusals).toBe(0);
    free = true;
    await eventually(() => started.length).toBe(1);
    expect(app.lines.get("t1")!.map((line) => line.id)).toEqual(started);
    expect(look((chats) => chats.delivery.dueChats())).toEqual([]);
  });

  it("takes a new conversation when the known one lost its mark, because it would run without the fence", async () => {
    const { host, turns, app, push } = setup({ emit: [event("A1")] });
    host.start();
    await eventually(() => turns.length).toBe(1);
    await settled();
    await host.stop();
    delete app.tasks.get("b1 t1")!.whatsapp;
    push(event("A2"));
    host.start();
    await eventually(() => turns.length).toBe(2);
    expect(turns[1]!.options.threadId).toBe("t2");
    expect(app.tasks.get("b1 t2")).toMatchObject({ whatsapp: true, outside: true });
  });

  it.each([["and no later message came", false], ["until a later turn ends well", true]])("keeps the chat waiting for a message that no bot could take, %s", async (_name, later) => {
    let asked = 0;
    // Only the second message finds an AI that cannot be confined.
    const { host, turns, end, look, answered, answer } = setup({ emit: [event("A1"), event("A2")], auto: false, canConfine: () => (asked += 1) !== 2 });
    host.start();
    await answered("A2").toEqual(["stored"]);
    await settled();
    expect(turns).toHaveLength(1);
    // The end of the turn makes the host look again, so it finds this one then.
    if (later) look((chats) => chats.store("n1", { ...text("A3"), kind: "text" }, "live"));
    expect(await answer(turns[0]!)).toMatchObject({ ok: true });
    end(turns[0]!.options, true);
    if (later) {
      await eventually(() => turns.length).toBe(2);
      expect(await answer(turns[1]!)).toMatchObject({ ok: true });
      end(turns[1]!.options, true);
    }
    await settled();
    expect(look((chats) => chats.delivery.chat("n1", ANN).waiting)).toBe(!later);
  });

  it("waits for the person when the turn fails", async () => {
    const { host, turns, end, look } = setup({ emit: [event("A1")], auto: false });
    host.start();
    await eventually(() => turns.length).toBe(1);
    end(turns[0]!.options, false);
    await settled();
    expect(look((chats) => chats.delivery.chat("n1", ANN))).toMatchObject({ waiting: true, owner: { bot: "b1" } });
  });

  it("waits while no turn may start, and then starts one", async () => {
    let held = true;
    const { host, turns, answered } = setup({ emit: [event("A1")], turnHeld: () => held });
    host.start();
    await answered("A1").toEqual(["stored"]);
    await settled();
    expect(turns).toHaveLength(0);
    held = false;
    await eventually(() => turns.length).toBe(1);
  });

  it("starts no turn for a chat in Keep private, for history, or on a server that others joined", async () => {
    const alone = { yes: true };
    const other = "1555010002@s.whatsapp.net";
    const { host, turns, answered, look } = setup({
      available: () => alone.yes,
      number: { privateChats: [ANN] },
      emit: [event("P1"), { ...event("H1", { chat: other, sender: other }), source: "history" }, event("A1", { chat: other, sender: other })],
    });
    host.start();
    alone.yes = false;
    await answered("A1").toEqual(["stored"]);
    await settled();
    expect(turns).toHaveLength(0);
    alone.yes = true;
    await eventually(() => turns.length).toBe(1);
    expect(turns[0]!.prompt).toContain("words of A1");
    expect(turns[0]!.prompt).not.toContain("words of P1");
    expect(look((chats) => chats.messages("n1", ANN))).toEqual([]);
  });

  it("uses a changed holder and Keep private at once, and leaves nothing of a private chat", async () => {
    const other = "1555010002@s.whatsapp.net";
    let held = true;
    const { host, turns, answered, look, wa } = setup({ turnHeld: () => held, emit: [event("P1"), event("A1", { chat: other, sender: other })] });
    host.start();
    await answered("A1").toEqual(["stored"]);
    const kept = host.inbox()!.list("n1", "all", 50)!.chats.find(({ phoneEnd }) => phoneEnd === "0001")!;
    const settings = host.settings()!;
    expect(settings.holder("n1", { action: "add", kind: "bot", id: "b2", role: "answers", scope: "all" })).toBe("saved");
    expect(settings.holder("n1", { action: "change", kind: "bot", id: "b1", role: "read", scope: "all" })).toBe("saved");
    expect(settings.keepPrivate("n1", kept.id, true)).toBe("saved");
    expect(readdirSync(wa).filter((name) => name.startsWith("chats.db") && readFileSync(join(wa, name)).includes("words of P1"))).toEqual([]);
    held = false;
    await eventually(() => turns.length).toBe(1);
    await settled();
    expect(turns.map(({ bot }) => bot)).toEqual(["b2"]);
    expect(turns[0]!.prompt).toContain("words of A1");
    expect(look((chats) => chats.messages("n1", ANN))).toEqual([]);
    await host.stop();
    expect(host.settings()).toBeUndefined();
  });

  it("follows a changed order of the rules for the next message, and passes over a bot that may only read", async () => {
    const both = { holders: ["b1", "b2"].map((id) => ({ id, kind: "bot" as const, role: "answers" as const, scope: "all" as const })), rules: [{ holder: "b1", mentions: ["lamp"] }, { holder: "b2", mentions: ["words"] }] };
    const chat = (end: string) => ({ chat: `155501000${end}@s.whatsapp.net`, sender: `155501000${end}@s.whatsapp.net`, text: "words about a lamp" });
    const { host, turns, answered, push, busy } = setup({ number: both, emit: [event("P1", chat("1"))] });
    const next = async (id: string, end: string) => {
      await host.stop();
      push(event(id, chat(end)));
      host.start();
      await answered(id).toEqual(["stored"]);
      await eventually(() => busy.size).toBe(0);
    };
    host.start();
    await eventually(() => turns.map(({ bot }) => bot)).toEqual(["b1"]);
    const [first, second] = host.numbers()!.list()[0]!.rules;
    expect(host.settings()!.rule("n1", { action: "move", rule: second!.id, before: first!.id })).toBe("saved");
    await next("P2", "2");
    await eventually(() => turns.map(({ bot }) => bot)).toEqual(["b1", "b2"]);
    expect(host.settings()!.holder("n1", { action: "change", kind: "bot", id: "b2", role: "read", scope: "all" })).toBe("saved");
    expect(host.numbers()!.list()[0]!.rules.map(({ skipped }) => skipped)).toEqual([true, undefined]);
    await next("P3", "3");
    await eventually(() => turns.map(({ bot }) => bot)).toEqual(["b1", "b2", "b1"]);
    expect(host.connection("n1")).toEqual({ lastSeenAt: NOW, storageBytes: expect.any(Number), downloadedBytes: expect.any(Number) });
    expect(host.connection("n9")).toBe("no_number");
    await host.stop();
    expect(host.connection("n1")).toBe("not_running");
  });

  it("finds a mention of the number in a group only by the addresses that the program reports", async () => {
    const group = [{ type: "group", number: "n1", chat: GROUP, kind: "group", admins_only: false }];
    const said = event("G1", { chat: GROUP, sender: ANN }), called = event("G2", { chat: GROUP, sender: ANN, mentions: [SELF] }), after = event("G3", { chat: GROUP, sender: ANN });
    const without = setup({ emit: [...group, said, called, after] });
    without.host.start();
    await without.answered("G3").toEqual(["stored"]);
    await settled();
    expect(without.turns).toHaveLength(0);
    await without.host.stop();

    const withAddress = setup({ emit: [...group, said, called, after], args: [`--account=${SELF},self@lid`], auto: false });
    withAddress.host.start();
    await eventually(() => withAddress.turns.length).toBe(1);
    // The messages before the mention are the context. What came after it is not.
    expect(withAddress.turns[0]!.prompt).toMatch(/words of G1[\s\S]*words of G2/);
    expect(withAddress.turns[0]!.prompt).not.toContain("words of G3");
  });
});

it("stores nothing and starts no turn before WhatsApp told whose phone the number has, and leaves the messages with the program", async () => {
  const group = { type: "group", number: "n1", chat: GROUP, kind: "group", admins_only: false };
  const { host, turns, look, answered } = setup({ emit: [group, event("A1")], args: ["--account=none"] });
  host.start();
  await answered("A1").toEqual(["failed"]);
  await settled();
  expect(turns).toHaveLength(0);
  expect(look((chats) => chats.messages("n1", ANN))).toEqual([]);
  expect(host.numbers()!.list()[0]!.phone).toBeUndefined();
});

it("sends and unsends nothing before WhatsApp told whose phone the number has", async () => {
  const s = setup({ args: ["--account=none"], auto: false });
  s.look((chats) => {
    chats.delivery.numberSeen("n1");
    chats.outbox.prepare({ numberId: "n1", chat: ANN, id: "SENT", bot: "b1", text: "An earlier answer", self: SELF });
    chats.store("n1", { ...text("A1"), kind: "text" }, "live");
  });
  s.host.start();
  await eventually(() => s.turns.length).toBe(1);
  await eventually(() => s.host.numbers()!.list()[0]!.status.state).toBe("connected");
  expect(await s.answer(s.turns[0]!)).toMatchObject({ ok: false });
  expect(await s.host.person()!.unsend("n1", ID, seqOf(s, "SENT"))).toBe("not_running");
  expect(await s.host.older()!.ask("n1", s.host.inbox()!.list("n1", "all", 50)!.chats[0]!.id)).toBe("no_answer");
  await settled();
  expect(s.received().filter(({ type }) => ["send", "revoke", "typing", "history_request"].includes(type))).toEqual([]);
});

describe("takeover", () => {
  it("keeps bots quiet for 30 minutes after the person wrote from their own phone (AC-14)", async () => {
    const mine = event("ME", { from_me: true, sender: SELF, at: NOW - 60_000 });
    const { host, turns, clock, look, answered, push } = setup({ emit: [mine, event("A1")] });
    host.start();
    await answered("A1").toEqual(["stored"]);
    await settled();
    expect(turns).toHaveLength(0);
    expect(look((chats) => chats.delivery.chat("n1", ANN).quietUntil)).toBe(NOW - 60_000 + WA_QUIET_MS);
    await host.stop();

    clock.now = NOW - 60_000 + WA_QUIET_MS - 1;
    push(event("A2", { at: clock.now }));
    host.start();
    await answered("A2").toEqual(["stored"]);
    await settled();
    expect(turns).toHaveLength(0);
    await host.stop();

    clock.now += 1;
    push(event("A3", { at: clock.now }));
    host.start();
    await eventually(() => turns.length).toBe(1);
  });

  it("ends at once with Let bots answer now (AC-15)", async () => {
    const { host, turns, answered, push, look } = setup({ emit: [event("ME", { from_me: true, sender: SELF, at: NOW + 3_600_000 })] });
    expect(host.person()).toBeUndefined();
    host.start();
    await answered("ME").toEqual(["stored"]);
    // A phone that is ahead does not make the period longer.
    expect(look((chats) => chats.delivery.chat("n1", ANN).quietUntil)).toBe(NOW + WA_QUIET_MS);
    expect(host.person()!.endQuiet("n1", chatId("n1", "nobody@lid"))).toBe("no_chat");
    expect(host.person()!.endQuiet("n1", ID)).toBe("ended");
    await host.stop();
    push(event("A1"));
    host.start();
    await eventually(() => turns.length).toBe(1);
  });
});

it("gives a bot the message that came in the quiet period, when the person lets bots answer now", async () => {
  const s = setup({ emit: [event("ME", { from_me: true, sender: SELF, at: NOW }), event("A1", { at: NOW + 1 })], auto: false, number: { holders: ["b1", "b2"].map((id) => ({ id, kind: "bot" as const, role: "answers" as const, scope: "all" as const })) } });
  s.host.start();
  await s.answered("A1").toEqual(["stored"]);
  await settled();
  expect(s.turns).toEqual([]);
  expect(s.host.person()!.endQuiet("n1", ID)).toBe("ended");
  await eventually(() => s.turns.length).toBe(1);
  expect(s.turns[0]!.prompt).toContain("words of A1");
  // That bot can still give the chat and the message to another one.
  expect(await s.host.tool("whatsapp_handoff", s.caller(s.turns[0]!), { to: "b2" })).toMatchObject({ ok: true });
  await eventually(() => s.turns.length).toBe(2);
  expect(s.turns[1]).toMatchObject({ bot: "b2", prompt: expect.stringContaining("words of A1") });
});

describe("the person gives a chat to another bot", () => {
  const two = { holders: ["b1", "b2"].map((id) => ({ id, kind: "bot" as const, role: "answers" as const, scope: "all" as const })) };

  it("which has it when the person lets bots answer again", async () => {
    const s = setup({ emit: [event("ME", { from_me: true, sender: SELF, at: NOW })], number: two });
    s.host.start();
    await s.answered("ME").toEqual(["stored"]);
    expect(s.host.person()!.handTo("n1", ID, { kind: "bot", id: "b2" })).toBe("handed");
    expect(s.host.activity("n1")).toEqual([{ at: NOW, event: "given", to: "b2" }]);
    // It is still quiet: the person did not say that bots may write.
    await settled();
    expect(s.turns).toEqual([]);
    expect(s.host.person()!.endQuiet("n1", ID)).toBe("ended");
    await s.host.stop();
    s.push(event("A1", { at: NOW + 1 }));
    s.host.start();
    await eventually(() => s.turns.length).toBe(1);
    expect(s.turns[0]!.bot).toBe("b2");
    expect(s.logged.join()).not.toMatch(/words|1555/u);
  });

  it("while the first one works: the new one gets the message, and the first one can't answer any more", async () => {
    const s = setup({ emit: [event("A1")], auto: false, number: two });
    s.host.start();
    await eventually(() => s.turns.length).toBe(1);
    expect(s.host.person()!.handTo("n1", ID, { kind: "bot", id: "b2" })).toBe("handed");
    await eventually(() => s.turns.length).toBe(2);
    expect(s.turns[1]).toMatchObject({ bot: "b2", prompt: expect.stringContaining("words of A1") });
    expect(await s.answer(s.turns[0]!, "too late")).toMatchObject({ ok: false });
    expect(await s.answer(s.turns[1]!)).toMatchObject({ ok: true });
  });

  it.each([["starts", true], ["cannot start", false]])("while the turn of the first one %s: the new one still gets the message", async (_name, starts) => {
    const began: string[] = [];
    let go = () => {};
    const s = setup({
      emit: [event("A1")], number: two,
      startTurn: async (bot) => {
        began.push(bot);
        if (bot === "b2") return;
        await new Promise<void>((done) => { go = done; });
        if (!starts) throw Object.assign(new Error("paused"), { code: "bot_held" });
      },
    });
    s.host.start();
    await eventually(() => began).toEqual(["b1"]);
    expect(s.host.person()!.handTo("n1", ID, { kind: "bot", id: "b2" })).toBe("handed");
    go();
    await eventually(() => began).toEqual(["b1", "b2"]);
    await settled();
    expect(began).toHaveLength(2);
    expect(s.look((chats) => chats.delivery.chat("n1", ANN).owner?.bot)).toBe("b2");
    expect(s.look((chats) => chats.delivery.dueChats())).toEqual([]);
  });
});

describe("a stop in the middle of a message (AC-29)", () => {
  it.each([
    ["before it is stored", false],
    ["after it is stored and before the program hears it", true],
  ])("%s: it arrives again, is stored once, and starts one turn", async (_name, first) => {
    let broken = true;
    const { host, turns, look, answered, starts } = setup({
      emit: [event("A1")],
      openStore: (options) => {
        const chats = openChatStore(options);
        return { ...chats, store: (...args) => {
          if (!broken) return chats.store(...args);
          if (first) chats.store(...args);
          // The server is gone here: the program gets no answer.
          void host.stop();
          throw new Error("stopped");
        } };
      },
    });
    host.start();
    await eventually(() => host.running()).toBe(false);
    await host.stop();
    expect(turns).toHaveLength(0);
    broken = false;
    host.start();
    await answered("A1").toEqual([first ? "duplicate" : "stored"]);
    await eventually(() => turns.length).toBe(1);
    await settled();
    expect(turns).toHaveLength(1);
    expect(starts.count).toBe(2);
    expect(look((chats) => chats.messages("n1", ANN).filter((message) => !message.fromMe))).toHaveLength(1);
  });

  it("leaves the chat to the person when the stop cut the turn", async () => {
    const first = setup({ emit: [event("A1")], auto: false });
    first.host.start();
    await eventually(() => first.turns.length).toBe(1);
    await settled();
    await first.host.stop();
    const second = setup({ dir: first.dataDir, app: first.app });
    second.host.start();
    await settled();
    expect(second.turns).toHaveLength(0);
    expect(second.look((chats) => chats.delivery.chat("n1", ANN).waiting)).toBe(true);
  });

  it("gives what came after an answered line to a new turn", async () => {
    const app = seira();
    const first = setup({ emit: [event("A1")], app, startTurn: () => new Promise(() => {}) });
    first.host.start();
    await eventually(() => app.lines.get("t1")?.length).toBe(1);
    await first.host.stop();
    app.store.appendMessage("t1", { role: "bot", kind: "text", text: "A suggested answer" });
    const answered = setup({ dir: first.dataDir, app });
    answered.host.start();
    await settled();
    await answered.host.stop();
    expect(answered.turns).toHaveLength(0);
    // Nobody can tell from the conversation if the answer went out.
    expect(answered.look((chats) => chats.delivery.chat("n1", ANN).waiting)).toBe(true);
    first.look((chats) => chats.store("n1", { ...text("A2"), kind: "text" }, "live"));
    const second = setup({ dir: first.dataDir, app, auto: false, args: ["--connect-after=1500"] });
    second.host.start();
    await eventually(() => second.turns.length).toBe(1);
    // The number connects a moment after the start, and what did not leave until then takes no place in the turn.
    await eventually(async () => (await second.answer(second.turns[0]!)).ok).toBe(true);
    second.end(second.turns[0]!.options, true);
    await settled();
    expect(second.turns).toHaveLength(1);
    expect(second.turns[0]!.prompt).toContain("words of A2");
    expect(second.look((chats) => chats.delivery.chat("n1", ANN).waiting)).toBe(false);
  });

  it("does not start a second turn when the server stopped after the line was written", async () => {
    const app = seira();
    const first = setup({ emit: [event("A1")], app, startTurn: () => new Promise(() => {}) });
    first.host.start();
    await eventually(() => app.lines.get("t1")?.length).toBe(1);
    await first.host.stop();
    const second = setup({ dir: first.dataDir, app });
    second.host.start();
    await eventually(() => second.look((chats) => chats.delivery.dueChats().length)).toBe(0);
    expect(second.turns).toHaveLength(0);
    expect(second.look((chats) => chats.delivery.chat("n1", ANN).waiting)).toBe(true);
    expect(second.cut).toEqual(["t1"]);
  });
});

describe("a kill of the program (AC-21)", () => {
  it.each([
    ["before it is stored", false],
    ["after it is stored and before the program hears it", true],
  ])("while a message arrives, %s: the number reconnects, and the message is stored once and starts one turn", async (_name, first) => {
    let killed = false;
    const s = setup({
      auto: false,
      emit: [event("A1")],
      openStore: (options) => {
        const chats = openChatStore(options);
        return { ...chats, store: (...args) => {
          if (killed) return chats.store(...args);
          killed = true;
          const result = first ? chats.store(...args) : undefined;
          s.programs[0]!.kill("SIGKILL");
          if (!result) throw new Error("not stored");
          return result;
        } };
      },
    });
    const state = () => s.host.numbers()!.list()[0]!.status.state;
    s.host.start();
    await eventually(() => s.programs[0]?.signalCode).toBe("SIGKILL");
    await eventually(state).toBe("reconnecting");
    expect(s.received().some((row) => row.type === "stored")).toBe(false);
    await s.answered("A1").toEqual([first ? "duplicate" : "stored"]);
    await eventually(state).toBe("connected");
    await eventually(() => s.turns.length).toBe(1);
    await settled();
    expect(s.turns).toHaveLength(1);
    expect(s.programs).toHaveLength(2);
    expect(s.look((chats) => chats.messages("n1", ANN))).toHaveLength(1);
  });

  it("while an answer leaves: the bot hears that nobody knows if it arrived, and it is not sent again", async () => {
    const s = setup({ auto: false, emit: [event("A1")], args: ["--send=silent"] });
    const sends = () => s.received().filter((row) => row.type === "send").length;
    s.host.start();
    await eventually(() => s.turns.length).toBe(1);
    const answer = s.answer(s.turns[0]!);
    await eventually(sends).toBe(1);
    s.programs[0]!.kill("SIGKILL");
    expect(await answer).toEqual({ ok: false, error: expect.stringContaining("may or may not have arrived") });
    await eventually(() => s.host.numbers()!.list()[0]!.status.state).toBe("reconnecting");
    await eventually(() => s.host.numbers()!.list()[0]!.status.state).toBe("connected");
    await settled();
    expect(sends()).toBe(1);
    expect(s.look((chats) => chats.messages("n1", ANN).filter((message) => message.fromMe))).toMatchObject([{ text: "An answer", by: "b1" }]);
  });
});

describe("what a bot does with its tools", () => {
  const quiet = (s: ReturnType<typeof setup>) => s.look((chats) => chats.delivery.chat("n1", ANN).quietUntil);

  it.each(["before", "after"])("knows its own message when it comes back %s the result: one message and no quiet period", async (when) => {
    const s = setup({ emit: [event("A1")], args: [`--echo=${when}`] });
    s.host.start();
    await s.answered("A1").toEqual(["stored"]);
    await eventually(() => s.received().filter((row) => row.event === "echo-1").map((row) => row.outcome)).toEqual(["duplicate"]);
    await allAnswered(s);
    expect(s.look((chats) => chats.messages("n1", ANN)).filter((message) => message.fromMe)).toMatchObject([{ text: "An answer", by: "b1" }]);
    expect(quiet(s)).toBeUndefined();
    expect(s.look((chats) => chats.delivery.chat("n1", ANN).waiting)).toBe(false);
  });

  it("still counts what the person typed on the phone as a reason to be quiet", async () => {
    const s = setup({ emit: [event("A1"), event("P1", { from_me: true, sender: SELF, at: NOW })], auto: false });
    s.host.start();
    await s.answered("P1").toEqual(["stored"]);
    expect(quiet(s)).toBe(NOW + WA_QUIET_MS);
  });

  it("leaves the chat waiting when the turn ends well without an answer in it", async () => {
    const s = setup({ emit: [event("A1")], auto: false });
    s.host.start();
    await eventually(() => s.turns.length).toBe(1);
    s.end(s.turns[0]!.options, true);
    await settled();
    expect(s.look((chats) => chats.delivery.chat("n1", ANN))).toMatchObject({ waiting: true, owner: { bot: "b1" } });
  });

  it("leaves the chat waiting when the last answer did not go out", async () => {
    const s = setup({ emit: [event("A1")], args: ["--send=rejected"], auto: false });
    s.host.start();
    await eventually(() => s.turns.length).toBe(1);
    expect(await s.answer(s.turns[0]!)).toMatchObject({ ok: false });
    s.end(s.turns[0]!.options, true);
    await settled();
    expect(s.look((chats) => chats.delivery.chat("n1", ANN).waiting)).toBe(true);
  });

  it("gives a chat to another bot, which gets the message and keeps the chat (AC-20)", async () => {
    const s = setup({ emit: [event("A1")], auto: false, number: { holders: [{ id: "b1", kind: "bot", role: "answers", scope: "all" }, { id: "b2", kind: "bot", role: "answers", scope: "all" }] } });
    s.host.start();
    await eventually(() => s.turns.length).toBe(1);
    expect(await s.host.tool("whatsapp_handoff", s.caller(s.turns[0]!), { to: "Second bot" })).toMatchObject({ ok: true });
    expect(s.host.activity("n1")).toMatchObject([{ event: "handoff", bot: "b1", to: "b2" }]);
    await eventually(() => s.turns.length).toBe(2);
    expect(s.turns[1]!.bot).toBe("b2");
    expect(s.turns[1]!.prompt).toContain("words of A1");
    // The first bot is still in its turn. It has no say in the chat any more, and its end takes nothing back.
    expect(await s.answer(s.turns[0]!, "too late")).toMatchObject({ ok: false });
    s.end(s.turns[0]!.options, true);
    await settled();
    expect(s.look((chats) => chats.delivery.chat("n1", ANN))).toMatchObject({ owner: { bot: "b2" }, waiting: true });
    expect(await s.answer(s.turns[1]!)).toMatchObject({ ok: true });
    s.end(s.turns[1]!.options, true);
    await settled();
    expect(s.look((chats) => chats.delivery.chat("n1", ANN))).toMatchObject({ owner: { bot: "b2" }, waiting: false });
    expect(s.turns).toHaveLength(2);
  });

  it("does not let the end of an earlier turn count the answer of the next bot, whose own turn fails", async () => {
    const s = setup({ emit: [event("A1")], auto: false, number: { holders: [{ id: "b1", kind: "bot", role: "answers", scope: "all" }, { id: "b2", kind: "bot", role: "answers", scope: "all" }] } });
    s.host.start();
    await eventually(() => s.turns.length).toBe(1);
    expect(await s.host.tool("whatsapp_handoff", s.caller(s.turns[0]!), { to: "b2" })).toMatchObject({ ok: true });
    await eventually(() => s.turns.length).toBe(2);
    s.end(s.turns[0]!.options, true);
    await settled();
    expect(await s.answer(s.turns[1]!)).toMatchObject({ ok: true });
    s.end(s.turns[1]!.options, false);
    await settled();
    expect(s.look((chats) => chats.delivery.chat("n1", ANN).waiting)).toBe(true);
  });

  it("keeps the bot that began when the person answers by another address, with no copy of its message", async () => {
    const LID = "7001@lid";
    const both = { holders: [{ id: "b2", kind: "bot" as const, role: "answers" as const, scope: "all" as const }, { id: "b1", kind: "bot" as const, role: "answers" as const, scope: "all" as const }] };
    const s = setup({ number: both, auto: false });
    s.host.start();
    const asked = { bot: "b1", thread: "own", turn: "own 1", fenced: false, person: true, active: () => true };
    await eventually(async () => (await s.host.tool("whatsapp_send", asked, { to: "+1555010001", text: "Hello" })).ok).toBe(true);
    await s.host.stop();
    s.push(event("A1", { chat: LID, sender: LID, sender_alt: ANN, at: NOW + 1 }));
    s.host.start();
    await eventually(() => s.turns.length).toBe(1);
    expect(s.turns[0]!.bot).toBe("b1");
    expect(s.turns[0]!.prompt).toMatch(/Hello[\s\S]*words of A1/);
  });

  it("ends the wait with a later message of the person, after the chat went to another bot and back", async () => {
    const s = setup({ emit: [event("A1")], auto: false, number: { holders: [{ id: "b1", kind: "bot", role: "answers", scope: "all" }, { id: "b2", kind: "bot", role: "answers", scope: "all" }] } });
    s.host.start();
    await eventually(() => s.turns.length).toBe(1);
    expect(await s.host.tool("whatsapp_handoff", s.caller(s.turns[0]!), { to: "b2" })).toMatchObject({ ok: true });
    await eventually(() => s.turns.length).toBe(2);
    s.end(s.turns[0]!.options, true);
    expect(await s.host.tool("whatsapp_handoff", s.caller(s.turns[1]!), { to: "b1" })).toMatchObject({ ok: true });
    s.end(s.turns[1]!.options, true);
    await settled();
    expect(s.look((chats) => chats.delivery.chat("n1", ANN))).toMatchObject({ owner: { bot: "b1" }, waiting: true });
    const asked = { bot: "b1", thread: "own", turn: "own 1", fenced: false, person: true, active: () => true };
    expect(await s.host.tool("whatsapp_send", asked, { to: chatId("n1", ANN), text: "x" })).toMatchObject({ ok: true });
    expect(s.look((chats) => chats.delivery.chat("n1", ANN).waiting)).toBe(false);
  });

  it("gives the chat back to the earlier bot when a turn could not start", async () => {
    const s = setup({ emit: [event("A1")], startTurn: async () => { throw Object.assign(new Error("paused"), { code: "bot_held" }); } });
    s.host.start();
    await eventually(() => s.look((chats) => chats.delivery.chat("n1", ANN).waiting)).toBe(true);
    expect(s.look((chats) => chats.delivery.chat("n1", ANN).owner)).toBeUndefined();
  });

  it("unsends a message of a bot for everyone, and nothing else (AC-19)", async () => {
    const s = setup({ emit: [event("A1")] });
    s.host.start();
    await eventually(() => s.look((chats) => chats.delivery.chat("n1", ANN).waiting === false && chats.messages("n1", ANN).length)).toBe(2);
    const sent = s.look((chats) => chats.messages("n1", ANN)).find((message) => message.by === "b1")!;
    expect(await s.host.person()!.unsend("n1", ID, seqOf(s, "A1"))).toBe("no_message");
    expect(await s.host.person()!.unsend("n1", chatId("n1", "other@lid"), seqOf(s, sent.id))).toBe("no_message");
    const at = s.clock.now;
    s.clock.now = sent.at + WHATSAPP_UNSEND_WINDOW_MS;
    expect(await s.host.person()!.unsend("n1", ID, seqOf(s, sent.id))).toBe("too_late");
    expect(s.received().filter((row) => row.type === "revoke")).toEqual([]);
    s.clock.now = at;
    expect(await s.host.person()!.unsend("n1", ID, seqOf(s, sent.id))).toBe("unsent");
    expect(s.received().filter((row) => row.type === "revoke")).toHaveLength(1);
    expect(s.look((chats) => chats.messages("n1", ANN)).find((message) => message.id === sent.id)).toMatchObject({ deleted: true, text: null });
    expect(await s.host.person()!.unsend("n1", ID, seqOf(s, sent.id))).toBe("no_message");
    expect(s.look((chats) => chats.outbox.activity("n1")).map(({ event: name, detail }) => [name, detail])).toEqual([["unsent", "b1"], ["sent", "b1"]]);
    expect(s.host.activity("n1")).toEqual([{ at, event: "unsent", bot: "b1" }, { at: expect.any(Number), event: "sent", bot: "b1" }]);
    expect(s.host.activity("n2")).toBe("no_number");
    s.look((chats) => { for (let n = 0; n <= WHATSAPP_ACTIVITY_LIMIT; n += 1) chats.outbox.note("n1", "sent", "b1"); });
    expect(s.host.activity("n1")).toHaveLength(WHATSAPP_ACTIVITY_LIMIT);
    await s.host.stop();
    expect(s.host.activity("n1")).toBe("not_running");
  });

  it("writes no words, names or phone numbers to a log or to the activity (AC-25)", async () => {
    const s = setup({ emit: [event("A1")], args: ["--send=failed"], auto: false });
    s.host.start();
    await eventually(() => s.turns.length).toBe(1);
    const turn = s.turns[0]!;
    const answers = [
      await s.answer(turn, "reply-words"),
      await s.host.tool("whatsapp_read", s.caller(turn), { action: "chats" }),
      await s.host.tool("whatsapp_handoff", s.caller(turn), { to: "nobody-words" }),
      await s.host.tool("whatsapp_send", { ...s.caller(turn), fenced: false, person: true }, { to: "+1555010777", text: "send-words" }),
    ];
    expect(answers.every((one) => !one.ok)).toBe(true);
    const rows = s.look((chats) => { const db = new DatabaseSync(chats.file); try { return db.prepare("SELECT event, detail FROM wa_log").all(); } finally { db.close(); } });
    expect(rows.length).toBeGreaterThan(0);
    expect(JSON.stringify([s.logged, rows, answers])).not.toMatch(/words|1555/u);
  });

  it("writes nothing of an error of the chat store to the log or to the bot (AC-25)", async () => {
    const s = setup({
      emit: [event("A1")],
      auto: false,
      openStore: (options) => ({ ...openChatStore(options), search: (_number, query) => { throw new Error(`no such column: ${query} of ${ANN}`); } }),
    });
    s.host.start();
    await eventually(() => s.turns.length).toBe(1);
    const answer = await s.host.tool("whatsapp_read", s.caller(s.turns[0]!), { action: "search", query: "secret-words" });
    expect(answer).toMatchObject({ ok: false });
    expect(s.logged).toEqual(["a tool failed"]);
    expect(JSON.stringify(answer)).not.toMatch(/words|1555/u);
  });

  it("answers no tool when it does not run or may not run here any more", async () => {
    let available = true;
    const s = setup({ emit: [event("A1")], auto: false, available: () => available });
    s.host.start();
    await eventually(() => s.turns.length).toBe(1);
    expect(s.host.handles("b1")).toBe(true);
    expect(s.host.handles("b2")).toBe(false);
    available = false;
    expect(await s.answer(s.turns[0]!)).toMatchObject({ ok: false });
    expect(s.host.handles("b1")).toBe(false);
    expect(s.host.person()).toBeUndefined();
    available = true;
    await s.host.stop();
    expect(await s.answer(s.turns[0]!)).toMatchObject({ ok: false });
    expect(s.host.handles("b1")).toBe(false);
  });
});

describe("a line of an earlier version", () => {
  it("has no mark, and does not hold up the server", async () => {
    const app = seira();
    const first = setup({ emit: [event("A1")], app, startTurn: () => new Promise(() => {}) });
    first.host.start();
    await eventually(() => app.lines.get("t1")?.length).toBe(1);
    await first.host.stop();
    const raw = new DatabaseSync(join(first.wa, "chats.db"));
    raw.exec("UPDATE wa_message SET shown = NULL");
    raw.close();
    let rounds = 0;
    const read = app.store.messagesFor;
    // Without an end the rounds leave no time for a timer, so this ends them.
    app.store.messagesFor = (thread) => {
      if (++rounds > 50) void second.host.stop();
      return read(thread);
    };
    const second = setup({ dir: first.dataDir, app });
    second.host.start();
    await eventually(() => second.look((chats) => chats.delivery.dueChats().length)).toBe(0);
    expect(rounds).toBe(1);
    expect(second.turns).toHaveLength(0);
  });
});

describe("two chats of one person", () => {
  it("become one between the line and the restart, and the bot still gets the message that the line was not for", async () => {
    const app = seira(), lid = "2555010001@lid";
    const first = setup({ emit: [event("A1")], app, startTurn: () => new Promise(() => {}) });
    first.host.start();
    await eventually(() => app.lines.get("t1")?.length).toBe(1);
    await first.host.stop();
    first.look((chats) => chats.store("n1", { ...text("L1", { chat: lid, sender: lid }), kind: "text" }, "live"));
    // It came before the message that the line was for.
    const raw = new DatabaseSync(join(first.wa, "chats.db"));
    raw.exec("UPDATE wa_message SET seq = 0 WHERE id = 'L1'");
    raw.close();
    first.look((chats) => chats.store("n1", { ...text("L2", { chat: lid, sender: lid, sender_alt: ANN }), kind: "text" }, "live"));
    expect(first.look((chats) => chats.delivery.due("n1", ANN).map(({ message }) => message.id))).toEqual(["L1", "A1", "L2"]);
    const second = setup({ dir: first.dataDir, app });
    second.host.start();
    await eventually(() => second.turns.length).toBe(1);
    await settled();
    expect(second.turns).toHaveLength(1);
    expect(second.turns[0]!.prompt).toContain("words of L1");
    expect(second.look((chats) => chats.delivery.dueChats())).toEqual([]);
  });
});

describe("files of chats", () => {
  const bytes = "synthetic picture";
  const media = { mime: "image/png", size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), ref: Buffer.from(bytes).toString("base64url") };
  const downloads = (received: { type: string }[]) => received.filter(({ type }) => type === "download");
  const pathOf = (result: Awaited<ReturnType<WhatsAppHost["file"]>>) => (typeof result === "object" && result.ok ? result.path : "");

  async function opened(options: Options = {}) {
    const app = setup({ emit: [event("A1", { kind: "image", media })], ...options });
    app.host.start();
    await app.answered("A1").toEqual(["stored"]);
    const id = app.host.inbox()!.list("n1", "all", 50)!.chats[0]!.id;
    return { ...app, id, seq: seqOf(app, "A1") };
  }

  it("opens a file on demand, keeps it for the second time, and clears the downloaded files", async () => {
    const { host, id, seq, received } = await opened();
    expect(downloads(received())).toEqual([]);
    const first = await host.file("n1", id, seq);
    expect(pathOf(first) && readFileSync(pathOf(first), "utf8")).toBe(bytes);
    expect(downloads(received())).toHaveLength(1);
    expect(downloads(received())[0]).not.toHaveProperty("ref");
    const path = pathOf(first);
    expect(host.connection("n1")).toMatchObject({ downloadedBytes: bytes.length });
    const second = await host.file("n1", id, seq);
    expect(second).toEqual(first);
    expect(downloads(received())).toHaveLength(1);
    expect(host.clearMedia("n1")).toBe("cleared");
    expect(existsSync(path)).toBe(false);
    expect(host.connection("n1")).toMatchObject({ downloadedBytes: 0 });
    await host.file("n1", id, seq);
    expect(downloads(received())).toHaveLength(2);
  });

  it("says when the phone no longer has the file or the number is not linked", async () => {
    const gone = await opened({ args: ["--download=not_found"] });
    await expect(gone.host.file("n1", gone.id, gone.seq)).resolves.toEqual({ ok: false, error: "not_found" });
    await gone.host.stop();
    const off = await opened({ args: ["--download=not_linked"] });
    await expect(off.host.file("n1", off.id, off.seq)).resolves.toEqual({ ok: false, error: "not_linked" });
  });

  it("refuses an unknown chat, an unknown number, or a stopped host", async () => {
    const { host, id, seq } = await opened();
    await expect(host.file("n1", "c_00000000000000000000", seq)).resolves.toBe("no_chat");
    await expect(host.file("n9", id, seq)).resolves.toBe("no_number");
    expect(host.clearMedia("n9")).toBe("no_number");
    await host.stop();
    await expect(host.file("n1", id, seq)).resolves.toBe("not_running");
    expect(host.clearMedia("n1")).toBe("not_running");
  });

  it("refuses a file of a chat in Keep private and deletes the downloaded copy", async () => {
    const { host, id, seq } = await opened();
    const file = await host.file("n1", id, seq);
    expect(typeof file === "object" && file.ok).toBe(true);
    expect(host.settings()!.keepPrivate("n1", id, true)).toBe("saved");
    expect(existsSync(pathOf(file))).toBe(false);
    await expect(host.file("n1", id, seq)).resolves.toEqual({ ok: false, error: "not_found" });
    expect(host.connection("n1")).toMatchObject({ downloadedBytes: 0 });
  });
});

describe("new chats", () => {
  const history = (last: boolean, more: Record<string, unknown> = {}) => ({ type: "history", number: "n1", eid: `h-${last}`, messages: [text("OLD", { chat: "old@lid", sender: "old@lid" })], last, progress: last ? 1 : 0.5, ...more });
  const scoped: Partial<WaNumber> = { holders: [{ id: "b1", kind: "bot", role: "answers", scope: "new" }] };

  it("counts a chat as new only after the phone sent its old chats", async () => {
    const early = setup({ number: scoped, emit: [event("A1")] });
    early.host.start();
    await eventually(() => early.look((chats) => chats.delivery.chat("n1", ANN).waiting)).toBe(true);
    expect(early.turns).toHaveLength(0);
    await early.host.stop();

    const { host, turns, look, push } = setup({ number: scoped, emit: [history(true)] });
    host.start();
    await eventually(() => look((chats) => chats.messages("n1", "old@lid").length)).toBe(1);
    await settled();
    await host.stop();
    push(event("O2", { chat: "old@lid", sender: "old@lid" }), event("A1"));
    host.start();
    await eventually(() => turns.length).toBe(1);
    expect(turns[0]!.prompt).toContain("words of A1");
    expect(look((chats) => chats.delivery.chat("n1", "old@lid"))).toMatchObject({ isNew: false, waiting: true });
  });

  it("shows how far the old chats are, and leaves out the answer to a request for older messages", async () => {
    const { host, answered, look } = setup({ number: scoped, emit: [{ ...history(false), eid: "e-first", progress: undefined }] });
    expect(host.imports()).toBeUndefined();
    host.start();
    await answered("first").toEqual(["stored"]);
    expect(host.imports()?.list()).toEqual([{ number: "n1", state: "running", messages: 1, chats: 1 }]);
    await host.stop();
    expect(host.imports()).toBeUndefined();
    expect(look((chats) => chats.imports.list())).toMatchObject([{ state: "running", messages: 1 }]);

    const asked = setup({ number: scoped, emit: [{ ...history(true, { id: "r1" }), eid: "e-asked" }] });
    asked.host.start();
    await asked.answered("asked").toEqual(["stored"]);
    expect(asked.host.imports()?.list()).toEqual([]);
  });

  it("does not take the answer to a request for older messages as the end of the import, and stops waiting after a day", async () => {
    const { host, turns, look, push, clock } = setup({ number: scoped, emit: [history(true, { id: "r1" })] });
    host.start();
    await eventually(() => look((chats) => chats.messages("n1", "old@lid").length)).toBe(1);
    await settled();
    await host.stop();
    push(event("A1"));
    host.start();
    await eventually(() => look((chats) => chats.delivery.chat("n1", ANN).waiting)).toBe(true);
    expect(turns).toHaveLength(0);
    await host.stop();
    clock.now += WA_HISTORY_WAIT_MS + 1;
    const other = "1555010003@s.whatsapp.net";
    push(event("B1", { chat: other, sender: other, at: clock.now }));
    host.start();
    await eventually(() => turns.length).toBe(1);
  });
});
