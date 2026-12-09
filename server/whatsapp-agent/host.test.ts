import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { DirectSendInput } from "../direct-send.ts";
import type { Message } from "../store.ts";
import { startFakeWhatsAppAgent } from "../testing/fake-whatsapp-agent.ts";
import type { FakeWhatsAppAgent } from "../testing/fake-whatsapp-agent.ts";
import { createWhatsAppAgentHost } from "./host.ts";
import type { WhatsAppAgentHostDeps } from "./host.ts";
import { WhatsAppAgentStore } from "./store.ts";
import type { WhatsAppAgentRecord } from "./store.ts";

const BOT = "bot-1";
const KEY = "test-key-1234";
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
});

async function until(done: () => boolean, what = "condition"): Promise<void> {
  for (let i = 0; i < 600 && !done(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  if (!done()) throw new Error(`timed out waiting for ${what}`);
}
const settleBriefly = () => new Promise((resolve) => setTimeout(resolve, 80));

type Change = { type: string; botId?: string; threadId?: string };

async function setup(options: { preview?: boolean; held?: boolean; record?: Partial<WhatsAppAgentRecord>; busyAfterSend?: boolean; clock?: { t: number }; timers?: Array<() => void>; transcriber?: () => ((audio: Buffer, mime: string) => Promise<string | null>) | null; thread?: { id: string; path: Message[] } } = {}) {
  const fake: FakeWhatsAppAgent = await startFakeWhatsAppAgent({ key: KEY });
  cleanup.push(() => fake.close());
  const dataDir = mkdtempSync(join(tmpdir(), "wa-host-data-"));
  const attachmentsDir = mkdtempSync(join(tmpdir(), "wa-host-att-"));
  const outside = mkdtempSync(join(tmpdir(), "wa-host-out-"));
  cleanup.push(() => { for (const dir of [dataDir, attachmentsDir, outside]) rmSync(dir, { recursive: true, force: true }); });
  new WhatsAppAgentStore(dataDir).put({ botId: BOT, key: KEY, keyTail: "1234", state: "waiting_first_message", count: 0, connectedAt: 1, ...options.record });
  const peek = () => new WhatsAppAgentStore(dataDir).get(BOT);

  const bot: { id: string; name: string; movedTo?: unknown } = { id: BOT, name: "Scout" };
  const threads = new Set<string>();
  const paths = new Map<string, Message[]>();
  const titles: string[] = [];
  const listeners = new Set<(change: Change) => void>();
  const sends: DirectSendInput[] = [];
  if (options.thread) { threads.add(options.thread.id); paths.set(options.thread.id, options.thread.path); }
  const world = { busy: false, held: options.held ?? false, serial: 0 };
  const emit = (change: Change) => { for (const listener of listeners) listener(change); };

  const store = {
    bot: (id: string) => (id === BOT ? bot : undefined),
    bots: [bot],
    taskByThread: (_botId: string, threadId: string) => (threads.has(threadId) ? { threadId } : undefined),
    createTask: (_botId: string, title?: string, _activate?: boolean, ...rest: unknown[]) => {
      const task = { threadId: `thread-${++world.serial}` };
      threads.add(task.threadId);
      titles.push(title ?? "");
      (rest[rest.length - 1] as ((made: typeof task) => void) | undefined)?.(task);
      return task;
    },
    activePath: (threadId: string) => paths.get(threadId) ?? [],
    onChange: (listener: (change: Change) => void) => { listeners.add(listener); return () => void listeners.delete(listener); },
  };

  const send = vi.fn(async (input: DirectSendInput) => {
    sends.push(input);
    const path = paths.get(input.threadId) ?? [];
    paths.set(input.threadId, path);
    const known = path.find((message) => message.sendId === input.sendId);
    if (known) return { ok: true as const, threadId: input.threadId, message: known };
    const message = { id: `m${++world.serial}`, role: "user", kind: "text", text: input.text, sendId: input.sendId, requestPending: true } as unknown as Message;
    path.push(message);
    world.busy = options.busyAfterSend ?? true;
    emit({ type: "message", threadId: input.threadId });
    return { ok: true as const, threadId: input.threadId, message };
  });

  const reply = (threadId: string, text: string, extra: Partial<Message> = {}) => {
    const path = paths.get(threadId)!;
    (path.findLast((message) => message.role === "user") as { requestPending?: boolean }).requestPending = false;
    path.push({ id: `m${++world.serial}`, role: "bot", kind: "text", text, turnId: `turn-${world.serial}`, turnTerminal: true, ...extra } as unknown as Message);
    world.busy = false;
    emit({ type: "message", threadId });
  };

  const record = vi.fn();
  const deps: WhatsAppAgentHostDeps = {
    dataDir, attachmentsDir,
    env: { ...(options.preview === false ? {} : { SEIRA_WHATSAPP_AGENT_PREVIEW: "1" }), SEIRA_WHATSAPP_AGENT_URL: fake.url },
    store: store as never,
    available: () => true,
    held: () => world.held,
    send,
    busy: () => world.busy,
    handedOn: () => false,
    language: () => undefined,
    transcriber: options.transcriber ?? (() => null),
    record,
    ...(options.clock ? { now: () => options.clock!.t } : {}),
    ...(options.timers ? { setTimer: (run: () => void) => { options.timers!.push(run); return {}; } } : {}),
    log: () => undefined,
  };
  const host = createWhatsAppAgentHost(deps);
  cleanup.push(() => host.stop());
  host.start();
  const polling = () => until(() => fake.polls.length > 0, "the first poll");
  const texts = () => fake.sent.filter((sent) => sent.type === "text").map((sent) => (sent.body.text as { body: string }).body);
  const hear = async (message: Record<string, unknown> = { type: "text", text: { body: "Hello" } }) => { await polling(); return fake.push(message); };
  return { fake, host, bot, threads, paths, titles, sends, world, reply, emit, peek, texts, hear, polling, attachmentsDir, outside, record, send };
}

describe("WhatsApp agent host", () => {
  it("starts a turn in a conversation named WhatsApp and connects after the first reply", async () => {
    const w = await setup();
    const id = await w.hear();
    await until(() => w.sends.length === 1, "the turn");
    expect(w.sends[0]).toMatchObject({ botId: BOT, text: "Hello", sendId: `wa:${id}`, followUp: "queue", personPresent: true, trigger: { kind: "owner" } });
    expect(w.titles).toEqual(["WhatsApp"]);
    expect(w.peek()).toMatchObject({ creatorId: w.fake.creator, threadId: w.sends[0]!.threadId, state: "waiting_first_message", count: 1 });
    await until(() => w.fake.statuses.some((status) => status.messageId === id && status.typing), "read and typing");
    w.reply(w.sends[0]!.threadId, "Hi **there**");
    await until(() => w.texts().length === 1, "the reply");
    expect(w.texts()[0]).toBe("Hi *there*");
    await until(() => w.peek()?.state === "connected", "connected");
  });

  it("reuses the saved conversation for the next message", async () => {
    const w = await setup();
    await w.hear({ type: "text", text: { body: "one" } });
    await until(() => w.sends.length === 1);
    w.reply(w.sends[0]!.threadId, "ok");
    await until(() => w.texts().length === 1);
    w.fake.push({ type: "text", text: { body: "two" } });
    await until(() => w.sends.length === 2);
    expect(w.sends[1]!.threadId).toBe(w.sends[0]!.threadId);
    expect(w.titles).toHaveLength(1);
  });

  it("starts one turn for a message delivered twice", async () => {
    const w = await setup();
    await w.hear({ id: "wamid.DUP", type: "text", text: { body: "same" } });
    w.fake.push({ id: "wamid.DUP", type: "text", text: { body: "same" } });
    w.fake.push({ type: "text", text: { body: "later" } });
    await until(() => w.sends.length === 2, "both turns");
    await settleBriefly();
    expect(w.sends.map((input) => input.text)).toEqual(["same", "later"]);
  });

  it("converts the reply and splits it in parts of at most 4096 characters", async () => {
    const w = await setup();
    await w.hear();
    await until(() => w.sends.length === 1);
    w.reply(w.sends[0]!.threadId, `**Start**\n\n${"word ".repeat(1_500)}`);
    await until(() => w.texts().length >= 2, "two parts");
    expect(w.texts()[0]!.startsWith("*Start*")).toBe(true);
    for (const part of w.texts()) expect(part.length).toBeLessThanOrEqual(4_096);
  });

  it("sends the files of the turn by kind and skips tool images and files outside the attachments folder", async () => {
    const w = await setup();
    const pdf = join(w.attachmentsDir, "a.pdf");
    const png = join(w.attachmentsDir, "b.png");
    const fromTool = join(w.attachmentsDir, "c.png");
    const stray = join(w.outside, "secret.pdf");
    for (const path of [pdf, png, fromTool, stray]) writeFileSync(path, Buffer.from("data"));
    await w.hear();
    await until(() => w.sends.length === 1);
    w.reply(w.sends[0]!.threadId, "Here", {
      attachments: [
        { kind: "file", path: pdf, mime: "application/pdf", name: "a.pdf" },
        { kind: "image", path: png, mime: "image/png" },
        { kind: "image", path: fromTool, mime: "image/png", fromTool: true },
        { kind: "file", path: stray, mime: "application/pdf", name: "secret.pdf" },
      ],
    });
    await until(() => w.fake.sent.length === 3, "text, document and image");
    await settleBriefly();
    expect(w.fake.sent.map((sent) => sent.type)).toEqual(["text", "document", "image"]);
    expect((w.fake.sent[1]!.body.document as { filename: string }).filename).toBe("a.pdf");
    expect(w.fake.uploads).toHaveLength(2);
  });

  it("says a file is too big and uploads nothing", async () => {
    const w = await setup();
    const big = join(w.attachmentsDir, "big.pdf");
    writeFileSync(big, Buffer.alloc(16_000_001));
    await w.hear();
    await until(() => w.sends.length === 1);
    w.reply(w.sends[0]!.threadId, "Done", { attachments: [{ kind: "file", path: big, mime: "application/pdf", name: "big.pdf" }] });
    await until(() => w.texts().length === 2, "the too-big line");
    expect(w.texts()[1]).toBe("The file big.pdf is too big for WhatsApp. Open Seira to get it.");
    expect(w.fake.uploads).toHaveLength(0);
  });

  it("says once that a card waits for an answer", async () => {
    const w = await setup();
    await w.hear();
    await until(() => w.sends.length === 1);
    const path = w.paths.get(w.sends[0]!.threadId)!;
    path.push({ id: "card-1", role: "bot", kind: "options", card: { requestId: "r1", requestType: "approval" } } as unknown as Message);
    w.emit({ type: "message", threadId: w.sends[0]!.threadId });
    await until(() => w.texts().length === 1, "the waiting line");
    w.emit({ type: "message.patch", threadId: w.sends[0]!.threadId });
    w.emit({ type: "message", threadId: w.sends[0]!.threadId });
    await settleBriefly();
    expect(w.texts()).toEqual(["I need your answer before I go on. Open Seira to answer."]);
  });

  it("answers a paused bot with the paused line and starts no turn", async () => {
    const w = await setup({ held: true });
    await w.hear();
    await until(() => w.texts().length === 1, "the paused line");
    expect(w.texts()[0]).toBe("Scout is paused. Turn it on in Seira, then send your message again.");
    expect(w.send).not.toHaveBeenCalled();
  });

  it("answers an unknown message type with the unsupported line", async () => {
    const w = await setup();
    await w.hear({ type: "location", location: {} });
    await until(() => w.texts().length === 1, "the unsupported line");
    expect(w.texts()[0]).toContain("I can read text, photos, files and voice notes");
    expect(w.send).not.toHaveBeenCalled();
  });

  it("answers failed when a turn does not settle", async () => {
    const clock = { t: 1_000_000 };
    const timers: Array<() => void> = [];
    const w = await setup({ clock, timers, busyAfterSend: false });
    await w.hear();
    await until(() => w.sends.length === 1);
    await until(() => timers.length > 0, "the settle timer");
    clock.t += 9_000;
    timers.splice(0).forEach((run) => run());
    await until(() => w.texts().length === 1, "the failed line");
    expect(w.texts()[0]).toContain("I couldn't answer that");
  });

  it("forgets the person when WhatsApp refuses the recipient", async () => {
    const w = await setup({ record: { state: "connected" } });
    await w.hear();
    await until(() => w.sends.length === 1);
    w.fake.failNext("messages", { status: 403, code: 131005 });
    w.reply(w.sends[0]!.threadId, "Hi");
    await until(() => w.peek()?.creatorId === undefined && w.peek()?.state === "waiting_first_message", "the creator cleared");
    expect(w.texts()).toEqual([]);
  });

  it("stops and forgets the key when the bot is deleted", async () => {
    const w = await setup();
    await w.polling();
    w.emit({ type: "bot.deleted", botId: BOT });
    expect(w.peek()).toBeNull();
    w.fake.push({ type: "text", text: { body: "late" } });
    await settleBriefly();
    expect(w.send).not.toHaveBeenCalled();
  });

  it("stops and forgets the key when the bot moves away", async () => {
    const w = await setup();
    await w.polling();
    w.bot.movedTo = { state: "moved" };
    w.emit({ type: "bot", botId: BOT });
    expect(w.peek()).toBeNull();
  });

  it("starts no turn for a sender whose read status the platform refuses", async () => {
    const w = await setup();
    await w.polling();
    w.fake.failNext("statuses", { status: 403, code: 131005 });
    w.fake.push({ from: "user:999", type: "text", text: { body: "hi" } });
    await until(() => w.fake.polls.length >= 2, "the next poll");
    await settleBriefly();
    expect(w.send).not.toHaveBeenCalled();
    expect(w.peek()?.creatorId).toBeUndefined();
    expect(w.peek()?.count).toBe(0);
    expect(w.texts()).toEqual([]);
  });

  it("drops a message from another sender once the creator is known, without asking the platform", async () => {
    const w = await setup({ record: { creatorId: "user:1000001", state: "connected" } });
    await w.polling();
    w.fake.push({ from: "user:999", type: "text", text: { body: "hi" } });
    await until(() => w.fake.polls.length >= 2, "the next poll");
    await settleBriefly();
    expect(w.send).not.toHaveBeenCalled();
    expect(w.fake.statuses).toEqual([]);
    expect(w.peek()?.creatorId).toBe("user:1000001");
    expect(w.peek()?.count).toBe(0);
    expect(w.texts()).toEqual([]);
  });

  it("accepts the turn of a known creator before it sends the read status", async () => {
    const w = await setup({ record: { creatorId: "user:1000001", state: "connected" } });
    const real = w.send.getMockImplementation()!;
    let statusesAtSend = -1;
    w.send.mockImplementation(async (input) => { statusesAtSend = w.fake.statuses.length; return real(input); });
    const id = await w.hear();
    await until(() => w.fake.statuses.some((status) => status.messageId === id && status.typing), "read and typing");
    expect(statusesAtSend).toBe(0);
  });

  it("sends a read status without typing when a known creator is told the bot is paused", async () => {
    const w = await setup({ held: true, record: { creatorId: "user:1000001", state: "connected" } });
    const id = await w.hear();
    await until(() => w.texts().length === 1, "the paused line");
    expect(w.fake.statuses).toEqual([{ messageId: id, typing: false }]);
  });

  it("starts no turn for a message that is already in the conversation", async () => {
    const path = [
      { id: "old-1", role: "user", kind: "text", text: "earlier", sendId: "wa:wamid.OLD", requestPending: false },
      { id: "old-2", role: "bot", kind: "text", text: "answered", turnId: "t1", turnTerminal: true },
    ] as unknown as Message[];
    const w = await setup({ record: { creatorId: "user:1000001", state: "connected", threadId: "thread-old" }, thread: { id: "thread-old", path } });
    await w.hear({ id: "wamid.OLD", type: "text", text: { body: "earlier" } });
    await until(() => w.fake.polls.length >= 2, "the next poll");
    await settleBriefly();
    expect(w.send).not.toHaveBeenCalled();
    expect(w.texts()).toEqual([]);
  });

  it("sends the reply once after the host stops and starts while the turn runs", async () => {
    const w = await setup();
    await w.hear();
    await until(() => w.sends.length === 1, "the turn");
    const id = w.peek()!.pending![0]!;
    expect(id).toMatch(/^wamid\./u);
    w.host.stop();
    w.host.start();
    await until(() => w.fake.polls.length >= 2, "the poll after the restart");
    w.reply(w.sends[0]!.threadId, "Back");
    await until(() => w.texts().length === 1, "the reply");
    await settleBriefly();
    expect(w.texts()).toEqual(["Back"]);
    expect(w.send).toHaveBeenCalledTimes(1);
    await until(() => (w.peek()?.pending ?? []).length === 0, "the pending list cleared");
  });

  it("starts no turn and no typing when the bot is removed during a slow download", async () => {
    let release: (text: string) => void = () => undefined;
    const gate = new Promise<string>((resolve) => { release = resolve; });
    let asked = false;
    const w = await setup({ record: { creatorId: "user:1000001", state: "connected" }, transcriber: () => async () => { asked = true; return gate; } });
    const bytes = Buffer.from("voice");
    const media = w.fake.addMedia(bytes, "audio/ogg");
    await w.hear({ type: "audio", audio: { id: media.id, sha256: media.sha256, mime_type: "audio/ogg", voice: true } });
    await until(() => asked, "the slow transcription");
    w.emit({ type: "bot.deleted", botId: BOT });
    release("hello");
    await settleBriefly();
    expect(w.send).not.toHaveBeenCalled();
    expect(w.fake.statuses).toEqual([]);
  });

  it("keeps the key and stops polling while a move can still be cancelled", async () => {
    const w = await setup();
    await w.polling();
    w.bot.movedTo = { state: "moving" };
    w.emit({ type: "bot", botId: BOT });
    expect(w.peek()).not.toBeNull();
    await settleBriefly();
    w.fake.push({ type: "text", text: { body: "while moving" } });
    await settleBriefly();
    expect(w.send).not.toHaveBeenCalled();
    delete w.bot.movedTo;
    w.emit({ type: "bot", botId: BOT });
    await until(() => w.sends.length === 1, "the turn after the move was cancelled");
    expect(w.sends[0]!.text).toBe("while moving");
  });

  it("says once that a merged run failed", async () => {
    const clock = { t: 1_000_000 };
    const timers: Array<() => void> = [];
    const w = await setup({ clock, timers, busyAfterSend: false, record: { creatorId: "user:1000001", state: "connected" } });
    await w.hear({ type: "text", text: { body: "one" } });
    await until(() => w.sends.length === 1);
    const real = w.send.getMockImplementation()!;
    w.send.mockImplementation(async (input) => {
      delete (w.paths.get(input.threadId)![0] as { requestPending?: boolean }).requestPending;
      return real(input);
    });
    w.fake.push({ type: "text", text: { body: "two" } });
    await until(() => w.sends.length === 2);
    await until(() => timers.length >= 2, "both settle timers");
    clock.t += 9_000;
    timers.splice(0).forEach((run) => run());
    await until(() => w.texts().length >= 1, "the failed line");
    await settleBriefly();
    expect(w.texts()).toHaveLength(1);
    expect(w.texts()[0]).toContain("I couldn't answer that");
  });

  it("stops typing while a card waits and starts it again when the run goes on", async () => {
    const w = await setup();
    await w.hear();
    await until(() => w.sends.length === 1);
    const stopped = vi.spyOn(globalThis, "clearInterval");
    const started = vi.spyOn(globalThis, "setInterval");
    cleanup.push(() => { stopped.mockRestore(); started.mockRestore(); });
    const threadId = w.sends[0]!.threadId;
    const card = { id: "card-1", role: "bot", kind: "options", card: { requestId: "r1", requestType: "approval" } } as unknown as Message;
    w.paths.get(threadId)!.push(card);
    w.emit({ type: "message", threadId });
    await until(() => w.texts().length === 1, "the waiting line");
    expect(stopped).toHaveBeenCalled();
    expect(started).not.toHaveBeenCalled();
    (card.card as { answered?: boolean }).answered = true;
    w.emit({ type: "message.patch", threadId });
    await until(() => started.mock.calls.length > 0, "typing again");
  });

  it("does nothing while the preview gate is off", async () => {
    const w = await setup({ preview: false });
    await settleBriefly();
    expect(w.fake.polls).toHaveLength(0);
    mkdirSync(w.outside, { recursive: true });
  });
});
