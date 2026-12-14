import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { DirectSendInput } from "../direct-send.ts";
import { PublicError } from "../public-error.ts";
import { LIFECYCLE_HOLD_TEXT } from "../server-lifecycle.ts";
import type { Message } from "../store.ts";
import { startFakeWhatsAppAgent } from "../testing/fake-whatsapp-agent.ts";
import type { FakeWhatsAppAgent } from "../testing/fake-whatsapp-agent.ts";
import { createWhatsAppAgentHost } from "./host.ts";
import type { WhatsAppAgentHostDeps } from "./host.ts";
import { WhatsAppAgentStore } from "./store.ts";
import type { WhatsAppAgentRecord } from "./store.ts";

const BOT = "bot-1";
const KEY = "test-key-1234";
const CONN = "c0ffee".padEnd(32, "0");
const PERSON = "user:1000001";
const owe = (id: string, sent = 0, extra: { sending?: true; connection?: string; to?: string } = {}) => ({ id, sent, connection: CONN, to: PERSON, ...extra });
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

type Patch = Parameters<WhatsAppAgentStore["patch"]>[1];
class FlakyStore extends WhatsAppAgentStore {
  failing: boolean | ((patch: Patch) => boolean) = false;
  failures = 0;
  override patch(...args: Parameters<WhatsAppAgentStore["patch"]>): ReturnType<WhatsAppAgentStore["patch"]> {
    if (typeof this.failing === "function" ? this.failing(args[1]) : this.failing) {
      this.failures += 1;
      throw new Error("disk full");
    }
    return super.patch(...args);
  }
}

async function setup(options: { preview?: boolean; held?: boolean; record?: Partial<WhatsAppAgentRecord>; busyAfterSend?: boolean; clock?: { t: number }; timers?: Array<() => void>; transcriber?: () => ((audio: Buffer, mime: string) => Promise<string | null>) | null; thread?: { id: string; path: Message[] }; wrapFetch?: (fake: FakeWhatsAppAgent) => typeof fetch; flaky?: boolean; failWrites?: (patch: Patch) => boolean; prepare?: (fake: FakeWhatsAppAgent) => void; quickWaits?: boolean } = {}) {
  const fake: FakeWhatsAppAgent = await startFakeWhatsAppAgent({ key: KEY });
  cleanup.push(() => fake.close());
  const dataDir = mkdtempSync(join(tmpdir(), "wa-host-data-"));
  const attachmentsDir = mkdtempSync(join(tmpdir(), "wa-host-att-"));
  const outside = mkdtempSync(join(tmpdir(), "wa-host-out-"));
  cleanup.push(() => { for (const dir of [dataDir, attachmentsDir, outside]) rmSync(dir, { recursive: true, force: true }); });
  const seeded: WhatsAppAgentRecord = { botId: BOT, key: KEY, keyTail: "1234", connection: CONN, state: "waiting_first_message", count: 0, connectedAt: 1, ...options.record };
  const seed = new WhatsAppAgentStore(dataDir);
  seed.put(seeded);
  if (seeded.connection && seeded.creatorId) seed.grant(seeded.connection, seeded.creatorId);
  const peek = () => new WhatsAppAgentStore(dataDir).get(BOT);
  const saved = options.flaky ? new FlakyStore(dataDir) : undefined;
  if (saved && options.failWrites) saved.failing = options.failWrites;

  const bot: { id: string; name: string; movedTo?: unknown } = { id: BOT, name: "Scout" };
  const threads = new Set<string>();
  const paths = new Map<string, Message[]>();
  const titles: string[] = [];
  const listeners = new Set<(change: Change) => void>();
  const sends: DirectSendInput[] = [];
  if (options.thread) { threads.add(options.thread.id); paths.set(options.thread.id, options.thread.path); }
  const world = { busy: false, held: options.held ?? false, serial: 0, available: true };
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
    available: () => world.available,
    owner: () => true,
    ...(options.wrapFetch ? { fetchImpl: options.wrapFetch(fake) } : {}),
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
    ...(saved ? { saved } : {}),
    ...(options.quickWaits ? { sleep: async () => undefined } : {}),
  };
  options.prepare?.(fake);
  const host = createWhatsAppAgentHost(deps);
  cleanup.push(() => host.stop());
  host.start();
  /** `lost`: the process ended, so nothing the host held in memory is left. */
  const restart = (lost = false) => {
    const next = createWhatsAppAgentHost(lost ? { ...deps, saved: new WhatsAppAgentStore(dataDir) } : deps);
    cleanup.push(() => next.stop());
    next.start();
    return next;
  };
  const call = async (method: string, path: string, body: unknown = {}) => {
    let answer: { status: number; body: unknown } | null = null;
    const json = ((_res: unknown, status: number, sent: unknown) => { answer = { status, body: sent }; }) as never;
    await host.routes({ req: {} as never, res: {} as never, url: new URL(`http://x${path}`), path, method, auth: { kind: "loopback", scopes: ["admin"] } as never, json, readBody: (async () => body) as never });
    return answer as { status: number; body: { code?: string } } | null;
  };
  const polling = () => until(() => fake.polls.some((poll) => poll.timeout > 0), "a waiting poll");
  const texts = () => fake.sent.filter((sent) => sent.type === "text").map((sent) => (sent.body.text as { body: string }).body);
  const hear = async (message: Record<string, unknown> = { type: "text", text: { body: "Hello" } }) => { await polling(); return fake.push(message); };
  return { fake, host, restart, call, bot, threads, paths, titles, sends, world, reply, emit, peek, texts, hear, polling, attachmentsDir, outside, record, send, saved, dataDir };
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
    expect(w.peek()!.pending ?? []).toEqual([]);
  });

  it("owes no reply and sends nothing more after WhatsApp rejects the key on a poll", async () => {
    const w = await setup({ record: { creatorId: "user:1000001", state: "connected" } });
    await w.hear();
    w.fake.failNext("updates", { status: 401, code: 190 });
    await until(() => w.peek()?.state === "key_rejected", "key_rejected");
    await until(() => (w.peek()?.pending ?? []).length === 0, "the owed reply dropped");
    expect(w.sends).toHaveLength(1);
    w.reply(w.sends[0]!.threadId, "Back");
    await settleBriefly();
    expect(w.fake.sent).toEqual([]);
  });

  it("starts a new conversation when another person writes first, even when one is kept", async () => {
    const w = await setup({ record: { threadId: "thread-old", threadCreatorId: "user:1000002" }, thread: { id: "thread-old", path: [] } });
    await w.hear();
    await until(() => w.sends.length === 1, "the turn");
    expect(w.sends[0]!.threadId).not.toBe("thread-old");
    expect(w.titles).toEqual(["WhatsApp"]);
    expect(w.peek()).toMatchObject({ creatorId: w.fake.creator, threadId: w.sends[0]!.threadId, threadCreatorId: w.fake.creator });
  });

  it("goes on with a kept conversation when its own person writes first", async () => {
    const w = await setup({ record: { threadId: "thread-old", threadCreatorId: "user:1000001" }, thread: { id: "thread-old", path: [] } });
    await w.hear();
    await until(() => w.sends.length === 1, "the turn");
    expect(w.sends[0]!.threadId).toBe("thread-old");
    expect(w.titles).toEqual([]);
  });

  it("sends no saved reply after a start until a poll proves the key, and owes none when the key is refused", async () => {
    const w = await setup({
      prepare: (fake) => fake.failNext("updates", { status: 401, code: 190 }),
      record: { creatorId: PERSON, state: "connected", threadId: "thread-old", threadCreatorId: PERSON, connection: CONN, pending: [owe("wamid.X")] },
      thread: { id: "thread-old", path: [
      { id: "u1", role: "user", kind: "text", text: "hello", sendId: "wa:wamid.X", requestPending: false },
      { id: "b1", role: "bot", kind: "text", text: "Back", turnId: "t1", turnTerminal: true },
    ] as unknown as Message[] },
    });
    await until(() => w.peek()?.state === "key_rejected", "key_rejected");
    await until(() => (w.peek()?.pending ?? []).length === 0, "the owed reply dropped");
    await settleBriefly();
    expect(w.fake.sent).toEqual([]);
  });

  it("drops on start a reply owed to another connection or another person, and sends neither", async () => {
    const w = await setup({
      record: { creatorId: PERSON, state: "connected", threadId: "thread-old", threadCreatorId: PERSON, connection: CONN, pending: [owe("wamid.X", 0, { connection: "d".repeat(32) }), owe("wamid.Y", 0, { to: "user:1000002" })] },
      thread: { id: "thread-old", path: [...[
      { id: "u1", role: "user", kind: "text", text: "hello", sendId: "wa:wamid.X", requestPending: false },
      { id: "b1", role: "bot", kind: "text", text: "Back", turnId: "t1", turnTerminal: true },
    ] as unknown as Message[], { id: "u2", role: "user", kind: "text", text: "two", sendId: "wa:wamid.Y", requestPending: false }, { id: "b2", role: "bot", kind: "text", text: "Two", turnId: "t2", turnTerminal: true }] as unknown as Message[] },
    });
    await until(() => (w.peek()?.pending ?? []).length === 0, "the stale replies dropped");
    await w.polling();
    await settleBriefly();
    expect(w.fake.sent).toEqual([]);
  });

  it("keeps a bot stopped while its refused key cannot be saved, and saves it later", async () => {
    const timers: Array<() => void> = [];
    const w = await setup({ flaky: true, timers, record: { creatorId: PERSON, state: "connected" } });
    w.saved!.failing = (patch) => patch.state === "key_rejected";
    await w.hear();
    w.fake.failNext("updates", { status: 401, code: 190 });
    await until(() => w.saved!.failures >= 2, "the refused key, not saved");
    await settleBriefly();
    expect(w.peek()!.state).toBe("connected");
    const polls = w.fake.polls.length;
    expect((await w.call("POST", `/api/bots/${BOT}/whatsapp-agent/check`))?.status).toBe(200);
    w.emit({ type: "bot", botId: BOT });
    w.reply(w.sends[0]!.threadId, "Back");
    await settleBriefly();
    expect(w.fake.polls).toHaveLength(polls);
    expect(w.fake.sent).toEqual([]);
    w.saved!.failing = false;
    timers.splice(0).forEach((run) => run());
    await until(() => w.peek()?.state === "key_rejected", "the refused key saved");
    expect(w.peek()!.pending ?? []).toEqual([]);
    await settleBriefly();
    expect(w.fake.sent).toEqual([]);
  });

  describe("a connection's grants", () => {
    it("keeps a refused person refused after a process loss, though the saved state could not say so", async () => {
      const w = await setup({
        flaky: true,
        failWrites: (patch) => "creatorId" in patch && patch.creatorId === undefined,
        prepare: (fake) => fake.failNext("messages", { status: 403, code: 131005 }),
        record: { creatorId: PERSON, state: "connected", threadId: "thread-old", threadCreatorId: PERSON, pending: [owe("wamid.X")] },
        thread: { id: "thread-old", path: [
      { id: "u1", role: "user", kind: "text", text: "hello", sendId: "wa:wamid.X", requestPending: false },
      { id: "b1", role: "bot", kind: "text", text: "Back", turnId: "t1", turnTerminal: true },
    ] as unknown as Message[] },
      });
      await until(() => w.saved!.failures > 0, "the refusal, not saved");
      expect(w.peek()).toMatchObject({ creatorId: PERSON, state: "connected", pending: [{ id: "wamid.X" }] });
      w.host.stop();
      const polls = w.fake.polls.length;
      w.restart(true);
      await until(() => w.fake.polls.length > polls + 1, "polls after the start");
      await until(() => w.peek()?.creatorId === undefined, "the refusal saved on start");
      await settleBriefly();
      expect(w.fake.sent).toEqual([]);
      expect(w.peek()).toMatchObject({ state: "waiting_first_message", threadCreatorId: PERSON });
      expect(w.peek()!.pending ?? []).toEqual([]);
      await w.hear();
      await until(() => w.sends.length === 1, "a new message from the same person, checked again");
      expect(w.sends[0]!.threadId).toBe("thread-old");
      expect(w.peek()!.creatorId).toBe(PERSON);
    });

    it("sends no test message, and no line, to a person whose grant ended", async () => {
      const w = await setup({ record: { creatorId: PERSON, state: "connected" } });
      await w.polling();
      expect(new WhatsAppAgentStore(w.dataDir).revoke(CONN)).toBe(true);
      const answer = await w.call("POST", `/api/bots/${BOT}/whatsapp-agent/test`);
      expect(answer).toMatchObject({ status: 422, body: { code: "not_creator" } });
      await until(() => w.peek()?.creatorId === undefined, "the person forgotten");
      expect(w.fake.sent).toEqual([]);
    });

    it("gives a record without a connection one before it starts", async () => {
      const w = await setup({ record: { connection: undefined } });
      await w.hear();
      await until(() => w.sends.length === 1, "the turn");
      expect(w.peek()!.connection).toMatch(/^[0-9a-f]{32}$/u);
      expect(w.peek()!.connection).not.toBe(CONN);
      w.reply(w.sends[0]!.threadId, "Back");
      await until(() => w.texts().length === 1, "the reply");
    });
  });

  describe("accepting messages", () => {
    const kept = { creatorId: PERSON, state: "connected", threadId: "thread-old", threadCreatorId: PERSON, connection: CONN } as const;

    it("does not resend a completed notice when a held batch returns after restart", async () => {
      const noticeId = "wamid.NOTICE";
      const textId = "wamid.HELD";
      const w = await setup({
        quickWaits: true,
        record: { ...kept, offset: "1" },
        thread: { id: "thread-old", path: [] },
        prepare: (fake) => {
          fake.push({ id: noticeId, type: "location", location: {} });
          fake.push({ id: textId, type: "text", text: { body: "Hello" } });
        },
      });
      const send = w.send.getMockImplementation()!;
      w.send.mockImplementation(async () => {
        throw Object.assign(new PublicError(LIFECYCLE_HOLD_TEXT.restarting, 409), { code: "restarting" });
      });
      await until(() => w.texts().length === 1 && w.peek()?.pending?.length === 1 && w.peek()?.pending?.[0]?.id === textId, "the sent notice and held turn");
      await w.host.stop();
      expect(w.peek()?.offset).toBe("1");
      expect(w.peek()?.completedNotices).toEqual([noticeId]);
      const [notice] = w.texts();

      w.send.mockImplementation(send);
      w.restart(true);
      await until(() => w.peek()?.offset === "3", "the accepted batch");
      expect(w.sends).toMatchObject([{ sendId: `wa:${textId}`, threadId: "thread-old", text: "Hello" }]);
      w.reply("thread-old", "Back");
      await until(() => (w.peek()?.pending ?? []).length === 0, "the delivered reply");
      expect(w.texts()).toEqual([notice, "Back"]);
      expect(w.peek()?.completedNotices).toBeUndefined();
    });

    it.each(["restarting", "updating", "unknown"] as const)("keeps a message when turn admission reports %s", async (code) => {
      const w = await setup({ quickWaits: true, record: { ...kept, offset: "1" }, thread: { id: "thread-old", path: [] } });
      const send = w.send.getMockImplementation()!;
      w.send.mockImplementation(async () => { throw Object.assign(new PublicError(LIFECYCLE_HOLD_TEXT[code], 409), { code }); });
      const id = await w.hear();
      const polls = w.fake.polls.length;
      await until(() => w.fake.polls.length > polls, "the poll after the refused turn");
      expect(w.peek()?.offset).toBe("1");
      expect(w.peek()?.pending).toEqual([owe(id)]);
      expect(w.sends).toHaveLength(0);
      expect(w.texts()).toEqual([]);

      await w.host.stop();
      w.send.mockImplementation(send);
      w.restart(true);
      await until(() => w.peek()?.offset === "2", "the accepted message");
      expect(w.sends).toMatchObject([{ sendId: `wa:${id}`, threadId: "thread-old", text: "Hello" }]);
      w.reply("thread-old", "Back");
      await until(() => (w.peek()?.pending ?? []).length === 0, "the delivered reply");
      expect(w.texts()).toEqual(["Back"]);
    });

    it("keeps a message and its offset while its owed reply cannot be saved, and starts its turn once when saving works", async () => {
      const w = await setup({ flaky: true, record: kept, thread: { id: "thread-old", path: [] } });
      await w.polling();
      w.saved!.failing = true;
      const id = w.fake.push({ type: "text", text: { body: "Hello" } });
      await until(() => w.saved!.failures > 0, "the failed write");
      expect(w.send).not.toHaveBeenCalled();
      expect(w.fake.statuses.filter((status) => status.typing)).toEqual([]);
      w.saved!.failing = false;
      await until(() => w.sends.length === 1, "the turn");
      expect(w.sends[0]).toMatchObject({ sendId: `wa:${id}`, threadId: "thread-old" });
      expect(w.peek()!.pending).toMatchObject([{ id, sent: 0 }]);
      await settleBriefly();
      expect(w.send).toHaveBeenCalledTimes(1);
    });

    it("starts the turn of an owed reply whose turn never started when its message comes again", async () => {
      const w = await setup({ record: { ...kept, pending: [owe("wamid.X")] }, thread: { id: "thread-old", path: [] } });
      await settleBriefly();
      expect(w.peek()!.pending).toMatchObject([{ id: "wamid.X", sent: 0 }]);
      await w.hear({ id: "wamid.X", type: "text", text: { body: "Hello" } });
      await until(() => w.sends.length === 1, "the turn");
      expect(w.sends[0]).toMatchObject({ sendId: "wa:wamid.X", threadId: "thread-old" });
      w.reply("thread-old", "Back");
      await until(() => w.texts().length === 1, "the reply");
      await until(() => (w.peek()?.pending ?? []).length === 0, "pending cleared");
    });

    it("gives a message that keeps failing three tries, then the failed line, and starts no turn", async () => {
      const w = await setup({ quickWaits: true, record: kept, thread: { id: "thread-old", path: [] }, transcriber: () => { throw new Error("broken"); } });
      await w.hear();
      await until(() => w.texts().length === 1, "the failed line");
      expect(w.texts()[0]).toContain("I couldn't answer that");
      expect(w.fake.polls.length).toBeGreaterThanOrEqual(4);
      expect(w.send).not.toHaveBeenCalled();
      await settleBriefly();
      expect(w.texts()).toHaveLength(1);
      expect(w.peek()!.pending ?? []).toEqual([]);
    });

    it("takes a message again when its turn may have started, and starts that turn once", async () => {
      for (const lostAfter of [false, true]) {
        const w = await setup({ quickWaits: true });
        const real = w.send.getMockImplementation()!;
        let first = true;
        w.send.mockImplementation(async (input) => {
          if (first && !lostAfter) { first = false; throw new Error("no answer"); }
          const answer = await real(input);
          if (first) { first = false; throw new Error("no answer"); }
          return answer;
        });
        await w.hear();
        await until(() => w.sends.length === 1 && w.fake.polls.length >= 3, "the turn, after the message came again");
        w.reply(w.sends[0]!.threadId, "Back");
        await until(() => w.texts().length === 1, "the reply");
        await settleBriefly();
        expect(w.sends).toHaveLength(1);
        expect(w.texts()).toEqual(["Back"]);
        expect(w.send).toHaveBeenCalledTimes(lostAfter ? 1 : 2);
      }
    });

    it("saves the failed line for a refused turn before it goes out, and sends it once", async () => {
      const w = await setup();
      w.send.mockImplementation(async () => { throw Object.assign(new Error("no such bot"), { status: 404 }); });
      await w.hear();
      await until(() => w.texts().length === 1, "the failed line");
      expect(w.texts()[0]).toContain("I couldn't answer that");
      await until(() => (w.peek()?.pending ?? []).length === 0, "the line closed");
      await settleBriefly();
      expect(w.texts()).toHaveLength(1);
      expect(w.send).toHaveBeenCalledTimes(1);
    });

    it("makes a new message wait while 50 replies are owed, and takes it when one is delivered", async () => {
      const owed = Array.from({ length: 49 }, (_, at) => owe(`wamid.OLD${at}`));
      const w = await setup({ record: { ...kept, pending: owed }, thread: { id: "thread-old", path: [] } });
      await w.hear({ type: "text", text: { body: "first" } });
      await until(() => w.sends.length === 1, "the first turn");
      const second = w.fake.push({ type: "text", text: { body: "second" } });
      await until(() => w.fake.polls.length >= 3, "the poll again");
      expect(w.sends).toHaveLength(1);
      expect(w.peek()!.pending).toHaveLength(50);
      expect(w.fake.statuses.some((status) => status.messageId === second)).toBe(false);
      w.reply("thread-old", "Done");
      await until(() => w.sends.length === 2, "the waiting message");
      expect(w.sends[1]!.text).toBe("second");
      expect(w.texts()).toEqual(["Done"]);
      expect(w.peek()!.pending).toHaveLength(50);
    });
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

  it("asks WhatsApp about a saved creator once after a start, then accepts their turns before the read status", async () => {
    const w = await setup({ record: { creatorId: "user:1000001", state: "connected" } });
    const real = w.send.getMockImplementation()!;
    let statusesAtSend = -1;
    w.send.mockImplementation(async (input) => { statusesAtSend = w.fake.statuses.length; return real(input); });
    const first = await w.hear({ type: "text", text: { body: "first" } });
    await until(() => w.sends.length === 1, "the first turn");
    expect(statusesAtSend).toBe(1);
    expect(w.fake.statuses[0]).toEqual({ messageId: first, typing: false });
    w.reply(w.sends[0]!.threadId, "ok");
    await until(() => w.texts().length === 1, "the first reply");
    const before = w.fake.statuses.length;
    const id = w.fake.push({ type: "text", text: { body: "second" } });
    await until(() => w.fake.statuses.some((status) => status.messageId === id && status.typing), "read and typing");
    expect(statusesAtSend).toBe(before);
  });

  it("drops a saved creator that WhatsApp refuses after a start, and sends them nothing", async () => {
    const w = await setup({ record: { creatorId: PERSON, state: "connected" } });
    await w.polling();
    w.fake.failNext("statuses", { status: 403, code: 131005 });
    w.fake.push({ type: "text", text: { body: "hi" } });
    await until(() => w.peek()?.creatorId === undefined, "the person forgotten");
    await settleBriefly();
    expect(w.send).not.toHaveBeenCalled();
    expect(w.fake.sent).toEqual([]);
  });

  it("keeps a bot stopped when its disconnect cannot be saved, through a check and a bot change", async () => {
    const w = await setup({ flaky: true, record: { creatorId: PERSON, state: "connected" } });
    await w.polling();
    vi.spyOn(w.saved!, "removeForUndo").mockImplementation(() => { throw new Error("disk full"); });
    await expect(w.call("DELETE", `/api/bots/${BOT}/whatsapp-agent`)).rejects.toThrow();
    await settleBriefly();
    const polls = w.fake.polls.length;
    await w.call("POST", `/api/bots/${BOT}/whatsapp-agent/check`);
    w.emit({ type: "bot", botId: BOT });
    await settleBriefly();
    expect(w.fake.polls.length).toBe(polls);
    expect(w.fake.sent).toEqual([]);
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
    const id = w.peek()!.pending![0]!.id;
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
    expect(w.fake.statuses.filter((status) => status.typing)).toEqual([]);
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
  describe("reply delivery", () => {
    const parts = () => `${"word ".repeat(1_500)}`;
    const abortable = (init: RequestInit | undefined, onAbort?: () => void) =>
      new Promise<Response>((_resolve, reject) => {
        const stop = () => { onAbort?.(); reject(new DOMException("aborted", "AbortError")); };
        if (init?.signal?.aborted) return stop();
        init?.signal?.addEventListener("abort", stop, { once: true });
      });
    const isSend = (input: Parameters<typeof fetch>[0]) => String(input).endsWith("/messages");

    it("keeps a replaced connection's late results out of the new one", async () => {
      let held = false;
      const w = await setup({ record: { creatorId: PERSON, state: "connected" }, wrapFetch: () => (input, init) => { if (isSend(input)) { held = true; return abortable(init); } return fetch(input, init); } });
      await w.hear();
      await until(() => w.sends.length === 1);
      w.reply(w.sends[0]!.threadId, "Back");
      await until(() => held, "the held send");
      expect((await w.call("PUT", `/api/bots/${BOT}/whatsapp-agent`, { key: KEY }))?.status).toBe(200);
      await settleBriefly();
      const record = w.peek()!;
      expect(record.connection).toMatch(/^[0-9a-f]{32}$/u);
      expect(record.connection).not.toBe(CONN);
      expect(record.uncertain).toBeUndefined();
      expect((record.pending ?? []).every((item) => item.connection === record.connection)).toBe(true);
      expect(new WhatsAppAgentStore(w.dataDir).granted(CONN, PERSON)).toBe(false);
      expect(w.texts()).not.toContain("Back");
    });

    it("sends a saved line after a process loss when its first try could not go out", async () => {
      const timers: Array<() => void> = [];
      let tries = 0;
      const w = await setup({ held: true, timers, record: { creatorId: PERSON, state: "connected" }, wrapFetch: (fake) => (input, init) => { if (isSend(input) && (tries += 1) === 1) fake.failNext("messages", { status: 503, code: 131016 }); return fetch(input, init); } });
      const id = await w.hear();
      await until(() => tries === 1 && w.peek()?.pending?.[0]?.notice === "paused" && !w.peek()!.pending![0]!.sending, "the line saved, its try failed");
      expect(w.peek()!.pending).toMatchObject([{ id, sent: 0, notice: "paused" }]);
      expect(w.texts()).toEqual([]);
      w.host.stop();
      w.restart(true);
      await until(() => w.texts().length === 1, "the line after the start");
      await until(() => (w.peek()?.pending ?? []).length === 0, "the line closed");
      await settleBriefly();
      expect(w.texts()).toHaveLength(1);
    });

    it("never sends again a line whose result is unknown", async () => {
      const w = await setup({ held: true, record: { creatorId: PERSON, state: "connected" } });
      w.fake.failNext("messages", { status: 500, code: 2 });
      const id = await w.hear();
      await until(() => (w.peek()?.uncertain ?? []).includes(id), "the line marked as unknown");
      await until(() => (w.peek()?.pending ?? []).length === 0, "the line closed");
      w.host.stop();
      w.restart(true);
      await w.polling();
      await settleBriefly();
      expect(w.fake.sent).toEqual([]);
    });

    it("never sends again the part that was going out when the process stopped, and sends the rest after a start", async () => {
      let sends = 0;
      const w = await setup({ record: { creatorId: "user:1000001", state: "connected" }, wrapFetch: () => (input, init) => (isSend(input) && (sends += 1) === 2 ? new Promise<Response>(() => undefined) : fetch(input, init)) });
      const file = join(w.attachmentsDir, "a.pdf");
      writeFileSync(file, Buffer.from("data"));
      const id = await w.hear();
      await until(() => w.sends.length === 1);
      w.reply(w.sends[0]!.threadId, parts(), { attachments: [{ kind: "file", path: file, mime: "application/pdf", name: "a.pdf" }] });
      await until(() => w.fake.sent.length === 1 && sends === 2, "part 1 sent, part 2 going out");
      expect(w.peek()!.pending).toMatchObject([{ id, sent: 1, sending: true }]);
      w.host.stop();
      w.restart();
      await until(() => w.fake.sent.length === 2, "the last part");
      await until(() => (w.peek()?.pending ?? []).length === 0, "pending cleared");
      await settleBriefly();
      expect(w.fake.sent.map((sent) => sent.type)).toEqual(["text", "document"]);
      expect(w.peek()!.uncertain).toEqual([id]);
    });

    it("counts a part saved as going out as uncertain on start, and sends only the next part", async () => {
      const path = [
        { id: "u1", role: "user", kind: "text", text: "hello", sendId: "wa:wamid.X", requestPending: false },
        { id: "b1", role: "bot", kind: "text", text: `${"A".repeat(4000)}\n\n${"B".repeat(100)}`, turnId: "t1", turnTerminal: true },
      ] as unknown as Message[];
      const w = await setup({ record: { creatorId: PERSON, state: "connected", threadId: "thread-old", threadCreatorId: PERSON, connection: CONN, pending: [owe("wamid.X", 0, { sending: true })] }, thread: { id: "thread-old", path } });
      await until(() => w.texts().length === 1, "the next part");
      await until(() => (w.peek()?.pending ?? []).length === 0, "pending cleared");
      await settleBriefly();
      expect(w.texts()).toEqual(["B".repeat(100)]);
      expect(w.peek()!.uncertain).toEqual(["wamid.X"]);
    });

    it("sends no part while its start cannot be saved, and sends it once when saving works again", async () => {
      const timers: Array<() => void> = [];
      const w = await setup({ flaky: true, timers, record: { creatorId: "user:1000001", state: "connected" } });
      const id = await w.hear();
      await until(() => w.sends.length === 1);
      await until(() => (w.peek()?.pending ?? []).length === 1, "the owed reply");
      w.saved!.failing = true;
      w.reply(w.sends[0]!.threadId, "Back");
      await until(() => w.saved!.failures > 0 && timers.length > 0, "the retry timer");
      await settleBriefly();
      expect(w.fake.sent).toEqual([]);
      expect(w.peek()!.pending).toMatchObject([{ id, sent: 0 }]);
      w.saved!.failing = false;
      timers.splice(0).forEach((run) => run());
      await until(() => w.texts().length === 1, "the reply");
      await until(() => (w.peek()?.pending ?? []).length === 0, "pending cleared");
      await settleBriefly();
      expect(w.texts()).toEqual(["Back"]);
    });

    it("keeps a delivered reply owed until the saved state drops it, and never sends it again", async () => {
      const timers: Array<() => void> = [];
      const w = await setup({ flaky: true, timers, record: { creatorId: PERSON, state: "connected" } });
      const id = await w.hear();
      await until(() => w.sends.length === 1);
      w.saved!.failing = (patch) => Array.isArray(patch.pending) && patch.pending.length === 0;
      w.reply(w.sends[0]!.threadId, "Back");
      await until(() => w.texts().length === 1 && w.saved!.failures > 0, "the reply, then a failed close");
      expect(w.peek()!.pending).toMatchObject([{ id, sent: 1 }]);
      w.emit({ type: "message", threadId: w.sends[0]!.threadId });
      await settleBriefly();
      expect(w.texts()).toEqual(["Back"]);
      w.saved!.failing = false;
      timers.splice(0).forEach((run) => run());
      await until(() => (w.peek()?.pending ?? []).length === 0, "the reply closed");
      await settleBriefly();
      expect(w.texts()).toEqual(["Back"]);
    });

    it("keeps a reply pending after a failed send and sends it once on the retry", async () => {
      const timers: Array<() => void> = [];
      const w = await setup({ timers, record: { creatorId: "user:1000001", state: "connected" } });
      await w.hear();
      await until(() => w.sends.length === 1);
      w.fake.failNext("messages", { status: 503, code: 131016 });
      w.reply(w.sends[0]!.threadId, "Back");
      await until(() => timers.length > 0, "the retry timer");
      expect(w.peek()!.pending).toMatchObject([{ id: expect.stringMatching(/^wamid\./u), sent: 0 }]);
      expect(w.fake.sent).toEqual([]);
      timers.splice(0).forEach((run) => run());
      await until(() => w.texts().length === 1, "the retry");
      await until(() => (w.peek()?.pending ?? []).length === 0, "pending cleared");
      await settleBriefly();
      expect(w.texts()).toEqual(["Back"]);
    });

    it("never sends a part again when its result is unknown, and sends the next part", async () => {
      const w = await setup({ record: { creatorId: "user:1000001", state: "connected" } });
      const id = await w.hear();
      await until(() => w.sends.length === 1);
      w.fake.failNext("messages", { status: 500, code: 2 });
      w.reply(w.sends[0]!.threadId, parts());
      await until(() => w.texts().length === 1 && (w.peek()?.pending ?? []).length === 0, "part 2 and no pending");
      await settleBriefly();
      expect(w.texts()).toHaveLength(1);
      expect(w.texts()[0]!.startsWith("word")).toBe(true);
      expect(w.peek()!.uncertain).toEqual([id]);
    });

    it("sends nothing more and forgets the reply when the key is rejected in the middle", async () => {
      let sends = 0;
      const w = await setup({ record: { creatorId: "user:1000001", state: "connected" }, wrapFetch: (fake) => (input, init) => { if (isSend(input) && (sends += 1) === 2) fake.failNext("messages", { status: 401, code: 190 }); return fetch(input, init); } });
      await w.hear();
      await until(() => w.sends.length === 1);
      w.reply(w.sends[0]!.threadId, parts());
      await until(() => w.peek()?.state === "key_rejected", "key_rejected");
      await settleBriefly();
      expect(w.fake.sent).toHaveLength(1);
      expect(w.peek()!.pending ?? []).toEqual([]);
    });

    it("ends a held send when the bot is disconnected, and an undone record owes nothing", async () => {
      let held = false;
      const w = await setup({ record: { creatorId: "user:1000001", state: "connected" }, wrapFetch: () => (input, init) => { if (isSend(input)) { held = true; return abortable(init); } return fetch(input, init); } });
      await w.hear();
      await until(() => w.sends.length === 1);
      w.reply(w.sends[0]!.threadId, "Back");
      await until(() => held, "the held send");
      expect((await w.call("DELETE", `/api/bots/${BOT}/whatsapp-agent`))?.status).toBe(200);
      expect((await w.call("POST", `/api/bots/${BOT}/whatsapp-agent/restore`))?.status).toBe(200);
      await settleBriefly();
      expect(w.fake.sent).toEqual([]);
      expect(w.peek()!.pending).toBeUndefined();
    });

    it("never sends again a part whose request a move cut off, and sends the next part after the move is cancelled", async () => {
      let sends = 0;
      let held = false;
      const w = await setup({ record: { creatorId: "user:1000001", state: "connected" }, wrapFetch: () => (input, init) => { if (isSend(input) && (sends += 1) === 1) { held = true; return abortable(init); } return fetch(input, init); } });
      const id = await w.hear();
      await until(() => w.sends.length === 1);
      w.reply(w.sends[0]!.threadId, `${"A".repeat(4000)}\n\n${"B".repeat(100)}`);
      await until(() => held, "the held send");
      w.bot.movedTo = { state: "moving" };
      w.emit({ type: "bot", botId: BOT });
      await settleBriefly();
      expect(w.peek()!.pending).toMatchObject([{ id, sent: 1 }]);
      expect(w.peek()!.uncertain).toEqual([id]);
      delete w.bot.movedTo;
      w.emit({ type: "bot", botId: BOT });
      await until(() => w.texts().length === 1, "the second part");
      await until(() => (w.peek()?.pending ?? []).length === 0, "pending cleared");
      await settleBriefly();
      expect(w.texts()).toEqual(["B".repeat(100)]);
    });

    it("delivers nothing and stops polling when the server stops allowing agents, then delivers once and takes the held message on a later start", async () => {
      const w = await setup({ record: { creatorId: "user:1000001", state: "connected" } });
      const first = await w.hear();
      await until(() => w.sends.length === 1);
      w.world.available = false;
      w.reply(w.sends[0]!.threadId, "Back");
      await settleBriefly();
      expect(w.fake.sent).toEqual([]);
      expect(w.peek()!.pending).toHaveLength(1);
      const statusCount = w.fake.statuses.length;
      w.fake.push({ type: "text", text: { body: "again" } });
      await settleBriefly();
      const polls = w.fake.polls.length;
      await settleBriefly();
      expect(w.fake.statuses).toHaveLength(statusCount);
      expect(w.sends).toHaveLength(1);
      expect(w.fake.polls).toHaveLength(polls);
      w.world.available = true;
      w.restart();
      await until(() => w.texts().length === 1, "the reply");
      await until(() => w.sends.length === 2, "the held message");
      await until(() => !(w.peek()?.pending ?? []).some((item) => item.id === first), "the first reply cleared");
      await settleBriefly();
      expect(w.texts()).toEqual(["Back"]);
      expect(w.sends[1]!.text).toBe("again");
    });

    it("aborts an inbound media download when the bot stops", async () => {
      let aborted = false;
      let started = false;
      const w = await setup({ record: { creatorId: "user:1000001", state: "connected" }, wrapFetch: () => (input, init) => (String(input).includes("media-bytes") ? ((started = true), abortable(init, () => { aborted = true; })) : fetch(input, init)) });
      const media = w.fake.addMedia(Buffer.from("voice"), "audio/ogg");
      await w.hear({ type: "audio", audio: { id: media.id, sha256: media.sha256, mime_type: "audio/ogg", voice: true } });
      await until(() => started, "the download");
      w.emit({ type: "bot.deleted", botId: BOT });
      await until(() => aborted, "the abort");
      expect(w.send).not.toHaveBeenCalled();
    });
  });
});
