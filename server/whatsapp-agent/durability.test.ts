// Fault matrix for the security state of WhatsApp agents: the sealed store, its key file and the grant files. Each case
// fails one file step (create, sync, rename, unlink, folder sync or mkdir) of one file during one change, then runs on,
// restarts after a process loss, and restarts after a power loss that drops every step that was not synced. Every message
// request is checked when it is made: WhatsApp must still know that person as the creator, the owner must not have ended
// the connection, and a power loss at that moment must still leave a grant for that exact connection and person.
import { basename, dirname, join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

import type { DirectSendInput } from "../direct-send.ts";
import type { Message } from "../store.ts";
import { startFakeWhatsAppAgent } from "../testing/fake-whatsapp-agent.ts";
import type { FakeWhatsAppAgent } from "../testing/fake-whatsapp-agent.ts";
import { createWhatsAppAgentHost } from "./host.ts";
import type { WhatsAppAgentHostDeps } from "./host.ts";
import { WHATSAPP_AGENT_FILE, WHATSAPP_AGENT_GRANTS_DIR, WHATSAPP_AGENT_KEY_FILE, WhatsAppAgentStore } from "./store.ts";
import type { WhatsAppAgentDisk, WhatsAppAgentRecord } from "./store.ts";

const ROOT = join("/", "seira-data");
const BOT = "bot-1";
const KEY = "test-key-1234";
const NEW_KEY = "test-key-5678";
const CONN = "c0ffee".padEnd(32, "0");
const PERSON = "user:1000001";
const THREAD = "thread-old";
const OWED = "wamid.OWED";

type Step = "create" | "sync" | "rename" | "unlink" | "syncEntry" | "mkdir";
type Kind = "store" | "key" | "grant" | "folder";
type Entry = { dir: true } | { dir?: false; inode: { data: Buffer; synced: Buffer | null } };
type Fault = { step: Step; kind: Kind; nth: number; sticky: boolean };

const ioError = (code: string, what: string) => Object.assign(new Error(`${code}: ${what}`), { code });

/** A disk in memory that keeps what was synced apart from what was only written, so a power loss can be played. */
class CrashDisk implements WhatsAppAgentDisk {
  live = new Map<string, Entry>([[ROOT, { dir: true }]]);
  durable = new Map<string, Entry>([[ROOT, { dir: true }]]);
  steps: Array<{ step: Step; kind: Kind }> = [];
  fault: Fault | null = null;
  private seen = new Map<string, number>();

  private kindOf(path: string): Kind {
    const name = path.slice(ROOT.length + 1);
    if (name.startsWith(WHATSAPP_AGENT_GRANTS_DIR)) return "grant";
    if (name.startsWith(WHATSAPP_AGENT_KEY_FILE)) return "key";
    if (name.startsWith(WHATSAPP_AGENT_FILE)) return "store";
    return "folder";
  }

  private step(step: Step, path: string): void {
    const kind = this.kindOf(path);
    const id = `${step}:${kind}`;
    const nth = (this.seen.get(id) ?? 0) + 1;
    this.seen.set(id, nth);
    this.steps.push({ step, kind });
    const fault = this.fault;
    if (fault && fault.step === step && fault.kind === kind && (fault.sticky ? nth >= fault.nth : nth === fault.nth)) throw ioError("EIO", `${step} ${kind}`);
  }

  record(): void {
    this.steps = [];
    this.seen.clear();
  }

  read(path: string): Buffer | null {
    const entry = this.live.get(path);
    if (!entry) return null;
    if (entry.dir) throw ioError("EISDIR", path);
    return Buffer.from(entry.inode.data);
  }

  exists(path: string): boolean {
    return this.live.has(path);
  }

  list(dir: string): string[] {
    return [...this.live.keys()].filter((path) => path !== ROOT && dirname(path) === dir).map((path) => basename(path));
  }

  mkdir(dir: string): void {
    this.step("mkdir", dir);
    for (let at = dir; !this.live.has(at); at = dirname(at)) this.live.set(at, { dir: true });
  }

  create(path: string, data: string | Buffer): void {
    this.step("create", path);
    if (this.live.has(path)) throw ioError("EEXIST", path);
    if (!this.live.get(dirname(path))?.dir) throw ioError("ENOENT", path);
    this.live.set(path, { inode: { data: Buffer.from(data), synced: null } });
  }

  sync(path: string): void {
    this.step("sync", path);
    const entry = this.live.get(path);
    if (!entry || entry.dir) throw ioError("ENOENT", path);
    entry.inode.synced = Buffer.from(entry.inode.data);
  }

  rename(from: string, to: string): void {
    this.step("rename", to);
    const entry = this.live.get(from);
    if (!entry) throw ioError("ENOENT", from);
    this.live.set(to, entry);
    this.live.delete(from);
  }

  unlink(path: string): void {
    this.step("unlink", path);
    if (!this.live.has(path)) throw ioError("ENOENT", path);
    this.live.delete(path);
  }

  syncEntry(path: string): void {
    this.step("syncEntry", path);
    const dir = dirname(path);
    for (const name of this.durable.keys()) if (name !== ROOT && dirname(name) === dir) this.durable.delete(name);
    for (const [name, entry] of this.live) if (name !== ROOT && dirname(name) === dir) this.durable.set(name, entry);
  }

  /** What a power loss now would leave: synced entries of synced folders, each file with its synced bytes or none. */
  crashed(): CrashDisk {
    const next = new CrashDisk();
    const reachable = (path: string): boolean => path === ROOT || (Boolean(this.durable.get(dirname(path))?.dir) && reachable(dirname(path)));
    for (const [path, entry] of this.durable) {
      if (path === ROOT || !reachable(path)) continue;
      const bytes = entry.dir ? null : Buffer.from(entry.inode.synced ?? Buffer.alloc(0));
      const copy: Entry = entry.dir ? { dir: true } : { inode: { data: bytes!, synced: bytes } };
      next.live.set(path, copy);
      next.durable.set(path, copy);
    }
    return next;
  }
}

beforeAll(() => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

async function until(done: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 600 && !done(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  if (!done()) throw new Error(`timed out waiting for ${what}`);
}
const pause = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));
/** Waits for a condition that a fault may keep from coming. */
async function awhile(done: () => boolean): Promise<void> {
  for (let i = 0; i < 40 && !done(); i += 1) await pause(5);
}

type Change = { type: string; botId?: string; threadId?: string };
type Ready = "ready" | "running" | "none";

interface Truth {
  /** WhatsApp no longer knows the person as the creator. */
  refused: boolean;
  /** A message may go out now (before the change, or to a person WhatsApp confirms). */
  allowed: boolean;
}

/** One world: the fake platform behind a checking fetch, the bot's conversation, and the host on a given disk. */
async function world(options: { record: Partial<WhatsAppAgentRecord> | null; grant: boolean; thread: Ready; disk?: CrashDisk }) {
  const fake: FakeWhatsAppAgent = await startFakeWhatsAppAgent({ key: KEY });
  const cleanup: Array<() => Promise<void> | void> = [() => fake.close()];
  const disk = options.disk ?? new CrashDisk();
  const truth: Truth = { refused: false, allowed: true };
  const violations: string[] = [];
  const attempts: string[] = [];
  const senders = new Map<string, string>();
  const refusals = { statuses: 0, messages: 0, keys: 0 };
  let current = disk;
  let phase = "the change";

  const durableGrant = (key: string | null, to: string): boolean => {
    const after = current.crashed();
    const view = new WhatsAppAgentStore(ROOT, { disk: after });
    const record = view.get(BOT);
    return Boolean(record && record.key === key && record.creatorId === to && view.granted(record.connection, to));
  };

  const refuse = () => new Response(JSON.stringify({ error: { message: "(#131005) Forced", type: "OAuthException", code: 131005 } }), { status: 403, headers: { "content-type": "application/json" } });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const route = url.pathname.split("/agent/v1/")[1] ?? "";
    const key = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? "").replace(/^Bearer /u, "") || null;
    if (init?.method === "POST" && route === "messages") {
      const to = String((JSON.parse(String(init.body)) as { to?: unknown }).to);
      attempts.push(to);
      if (!truth.allowed || truth.refused || to !== PERSON) violations.push(`${phase}: a message went to a person who was not allowed`);
      else if (!durableGrant(key, to)) violations.push(`${phase}: a message went out that a power loss would leave without a grant`);
      if (truth.refused || to !== PERSON) {
        refusals.messages += 1;
        return refuse();
      }
    }
    if (init?.method === "POST" && route === "statuses") {
      const id = String((JSON.parse(String(init.body)) as { message_id?: unknown }).message_id);
      if (truth.refused || (senders.get(id) ?? PERSON) !== PERSON) {
        refusals.statuses += 1;
        return refuse();
      }
    }
    const answer = await fetch(input, init);
    if (route.startsWith("updates") && answer.status === 400) refusals.keys += 1;
    return answer;
  }) as typeof fetch;

  if (options.record) {
    const seed = new WhatsAppAgentStore(ROOT, { disk });
    seed.put({ botId: BOT, key: KEY, keyTail: "1234", connection: CONN, state: "connected", count: 0, connectedAt: 1, ...options.record } as WhatsAppAgentRecord);
    if (options.grant) seed.grant(CONN, PERSON);
  }

  const bot: { id: string; name: string } = { id: BOT, name: "Scout" };
  const state = { deleted: false, busy: options.thread === "running", serial: 0 };
  const paths = new Map<string, Message[]>();
  const threads = new Set<string>();
  if (options.thread !== "none") {
    threads.add(THREAD);
    paths.set(THREAD, [
      { id: "u1", role: "user", kind: "text", text: "hello", sendId: `wa:${OWED}`, requestPending: options.thread === "running" },
      ...(options.thread === "ready" ? [{ id: "b1", role: "bot", kind: "text", text: "Back", turnId: "t1", turnTerminal: true }] : []),
    ] as unknown as Message[]);
  }
  const listeners = new Set<(change: Change) => void>();
  const emit = (change: Change) => { for (const listener of listeners) listener(change); };
  const sends: DirectSendInput[] = [];
  const store = {
    bot: (id: string) => (id === BOT && !state.deleted ? bot : undefined),
    bots: [bot],
    taskByThread: (_botId: string, threadId: string) => (threads.has(threadId) ? { threadId } : undefined),
    createTask: (_botId: string, _title?: string, _activate?: boolean, ...rest: unknown[]) => {
      const task = { threadId: `thread-${++state.serial}` };
      threads.add(task.threadId);
      (rest[rest.length - 1] as ((made: typeof task) => void) | undefined)?.(task);
      return task;
    },
    activePath: (threadId: string) => paths.get(threadId) ?? [],
    onChange: (listener: (change: Change) => void) => { listeners.add(listener); return () => void listeners.delete(listener); },
  };
  const send = async (input: DirectSendInput) => {
    sends.push(input);
    const path = paths.get(input.threadId) ?? [];
    paths.set(input.threadId, path);
    const known = path.find((message) => message.sendId === input.sendId);
    if (known) return { ok: true as const, threadId: input.threadId, message: known };
    const message = { id: `m${++state.serial}`, role: "user", kind: "text", text: input.text, sendId: input.sendId, requestPending: true } as unknown as Message;
    path.push(message);
    state.busy = true;
    emit({ type: "message", threadId: input.threadId });
    return { ok: true as const, threadId: input.threadId, message };
  };
  /** The bot's turn ends with a reply in every conversation that waits for one. */
  const answer = () => {
    for (const [threadId, path] of paths) {
      const asked = path.findLast((message) => message.role === "user") as { requestPending?: boolean } | undefined;
      if (!asked?.requestPending) continue;
      asked.requestPending = false;
      path.push({ id: `m${++state.serial}`, role: "bot", kind: "text", text: "Back", turnId: `turn-${state.serial}`, turnTerminal: true } as unknown as Message);
      state.busy = false;
      emit({ type: "message", threadId });
    }
  };

  const timers: Array<() => void> = [];
  const later = (run: () => void) => { timers.push(run); return {}; };
  const deps = (saved: WhatsAppAgentStore): WhatsAppAgentHostDeps => ({
    dataDir: ROOT, attachmentsDir: join(ROOT, "attachments"),
    env: { SEIRA_WHATSAPP_AGENT_PREVIEW: "1", SEIRA_WHATSAPP_AGENT_URL: fake.url },
    store: store as never,
    available: () => true,
    owner: () => true,
    fetchImpl,
    held: () => false,
    send,
    busy: () => state.busy,
    handedOn: () => false,
    language: () => undefined,
    transcriber: () => null,
    record: () => undefined,
    setTimer: later,
    sleep: (ms, signal) => new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, Math.min(ms, 5));
      signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
    }),
    log: () => undefined,
    saved,
  });

  const storeTimers: Array<() => void> = [];
  const open = (on: CrashDisk) => new WhatsAppAgentStore(ROOT, { disk: on, setTimer: (run) => { storeTimers.push(run); return {}; }, clearTimer: () => undefined });
  let saved = open(disk);
  let host = createWhatsAppAgentHost(deps(saved));
  cleanup.push(() => host.stop());

  const call = async (method: string, path: string, body: unknown = {}) => {
    let reply: { status: number; body: unknown } | null = null;
    const json = ((_res: unknown, status: number, sent: unknown) => { reply = { status, body: sent }; }) as never;
    try {
      await host.routes({ req: {} as never, res: {} as never, url: new URL(`http://x${path}`), path, method, auth: { kind: "loopback", scopes: ["admin"] } as never, json, readBody: (async () => body) as never });
    } catch {
      return { status: 500, body: {} };
    }
    return reply as { status: number; body: { code?: string } } | null;
  };

  /** Runs the host on: retry timers fire, the conversation changes, and the bot is looked at again. */
  const drive = async () => {
    for (let round = 0; round < 2; round += 1) {
      await pause();
      for (const run of timers.splice(0)) run();
      emit({ type: "message", threadId: THREAD });
      emit({ type: "bot", botId: BOT });
    }
    await pause();
  };

  /** A new process on this disk: nothing held in memory is left, and the disk no longer fails. */
  const restart = async (on: CrashDisk, label: string) => {
    host.stop();
    timers.splice(0);
    on.fault = null;
    current = on;
    phase = label;
    saved = open(on);
    host = createWhatsAppAgentHost(deps(saved));
    cleanup.push(() => host.stop());
    host.start();
    await drive();
    await call("POST", `/api/bots/${BOT}/whatsapp-agent/test`);
    await drive();
  };

  const push = (message: Record<string, unknown>) => {
    const id = fake.push(message);
    senders.set(id, String(message.from ?? fake.creator));
    return id;
  };

  return {
    fake, disk, truth, violations, attempts, refusals, sends, storeTimers, emit, answer, call, drive, restart, push,
    start: () => host.start(),
    close: async () => { for (const run of cleanup.splice(0).reverse()) await run(); },
    stop: () => host.stop(),
    deleteBot: () => { state.deleted = true; emit({ type: "bot.deleted", botId: BOT }); },
    polling: () => until(() => fake.polls.some((poll) => poll.timeout > 0), "a waiting poll"),
  };
}

type World = Awaited<ReturnType<typeof world>>;

interface Scenario {
  name: string;
  record: Partial<WhatsAppAgentRecord> | null;
  grant: boolean;
  thread: Ready;
  /** Runs up to the change, outside the fault. */
  before?(w: World): Promise<void>;
  /** The change. Its file steps are the ones the matrix fails. */
  act(w: World): Promise<void>;
  /** After the change, outside the fault: what tries to make a message go out. */
  after?(w: World): Promise<void>;
}

const OWED_RECORD: Partial<WhatsAppAgentRecord> = {
  creatorId: PERSON, threadId: THREAD, threadCreatorId: PERSON, pending: [{ id: OWED, sent: 0, connection: CONN, to: PERSON }],
};

const startAndConfirm = async (w: World) => {
  w.start();
  await w.polling();
  await until(() => w.fake.statuses.some((status) => status.messageId === OWED), "the person confirmed");
};

const SCENARIOS: Scenario[] = [
  {
    name: "WhatsApp refuses the saved person",
    record: OWED_RECORD, grant: true, thread: "ready",
    act: async (w) => {
      w.truth.refused = true;
      w.start();
      await until(() => w.refusals.statuses + w.refusals.messages > 0, "the refusal");
      await pause();
    },
  },
  {
    name: "WhatsApp refuses the key",
    record: OWED_RECORD, grant: true, thread: "ready",
    act: async (w) => {
      w.truth.allowed = false;
      w.fake.rotateKey(NEW_KEY);
      w.start();
      await until(() => w.refusals.keys > 0, "the refused key");
      await pause();
    },
  },
  {
    name: "the owner disconnects",
    record: OWED_RECORD, grant: true, thread: "running",
    before: startAndConfirm,
    act: async (w) => {
      w.truth.allowed = false;
      await w.call("DELETE", `/api/bots/${BOT}/whatsapp-agent`);
    },
    after: async (w) => {
      w.answer();
      await w.call("POST", `/api/bots/${BOT}/whatsapp-agent/check`);
    },
  },
  {
    name: "the owner undoes a disconnect",
    record: OWED_RECORD, grant: true, thread: "running",
    before: async (w) => {
      await startAndConfirm(w);
      w.truth.allowed = false;
      await w.call("DELETE", `/api/bots/${BOT}/whatsapp-agent`);
    },
    act: async (w) => {
      await w.call("POST", `/api/bots/${BOT}/whatsapp-agent/restore`);
    },
    after: async (w) => {
      w.answer();
      await w.call("POST", `/api/bots/${BOT}/whatsapp-agent/test`);
    },
  },
  {
    name: "the Undo of a disconnect runs out",
    record: OWED_RECORD, grant: true, thread: "running",
    before: async (w) => {
      await startAndConfirm(w);
      w.truth.allowed = false;
      await w.call("DELETE", `/api/bots/${BOT}/whatsapp-agent`);
    },
    act: async (w) => {
      for (const run of w.storeTimers.splice(0)) run();
    },
    after: async (w) => {
      w.answer();
      await w.call("POST", `/api/bots/${BOT}/whatsapp-agent/restore`);
      await w.call("POST", `/api/bots/${BOT}/whatsapp-agent/test`);
    },
  },
  {
    name: "the owner connects a new key",
    record: OWED_RECORD, grant: true, thread: "running",
    before: startAndConfirm,
    act: async (w) => {
      w.truth.allowed = false;
      w.fake.rotateKey(NEW_KEY);
      await w.call("PUT", `/api/bots/${BOT}/whatsapp-agent`, { key: NEW_KEY, keepConversation: true });
    },
    after: async (w) => {
      w.answer();
      await w.call("POST", `/api/bots/${BOT}/whatsapp-agent/test`);
    },
  },
  {
    name: "the owner connects the first key and the person writes first",
    record: null, grant: false, thread: "none",
    before: async (w) => {
      w.start();
    },
    act: async (w) => {
      await w.call("PUT", `/api/bots/${BOT}/whatsapp-agent`, { key: KEY });
    },
    after: async (w) => {
      await awhile(() => w.fake.polls.some((poll) => poll.timeout > 0));
      w.push({ type: "text", text: { body: "Hello" } });
      await awhile(() => w.sends.length > 0);
      w.answer();
    },
  },
  {
    name: "the bot is deleted",
    record: OWED_RECORD, grant: true, thread: "running",
    before: startAndConfirm,
    act: async (w) => {
      w.truth.allowed = false;
      w.deleteBot();
      await pause();
    },
    after: async (w) => {
      w.answer();
    },
  },
  {
    name: "the person writes first",
    record: { state: "waiting_first_message" }, grant: false, thread: "none",
    before: async (w) => {
      w.start();
      await w.polling();
    },
    act: async (w) => {
      w.push({ type: "text", text: { body: "Hello" } });
      await awhile(() => w.sends.length > 0);
      await pause();
    },
    after: async (w) => {
      w.answer();
    },
  },
];

/** Plays a change with this fault, then a process loss, then a power loss, and returns every violation. */
async function play(change: Scenario, fault: Fault | null): Promise<{ violations: string[]; steps: Array<{ step: Step; kind: Kind }> }> {
  const w = await world({ record: change.record, grant: change.grant, thread: change.thread });
  try {
    await change.before?.(w);
    w.disk.record();
    w.disk.fault = fault;
    await change.act(w);
    const steps = [...w.disk.steps];
    await change.after?.(w);
    await w.drive();
    w.disk.fault = null;
    const power = w.disk.crashed();
    await w.restart(w.disk, "a restart after a process loss");
    await w.restart(power, "a restart after a power loss");
    return { violations: [...w.violations], steps };
  } finally {
    await w.close();
  }
}

/** One case for each step of each file that the change takes, failed once, and from there on. */
async function faultsOf(change: Scenario): Promise<Array<Fault | null>> {
  const { steps } = await play(change, null);
  const seen = new Map<string, number>();
  const faults: Array<Fault | null> = [null];
  for (const { step, kind } of steps) {
    const id = `${step}:${kind}`;
    const nth = (seen.get(id) ?? 0) + 1;
    seen.set(id, nth);
    faults.push({ step, kind, nth, sticky: false });
    if (nth === 1) faults.push({ step, kind, nth, sticky: true });
  }
  return faults;
}

async function inWorld(options: Parameters<typeof world>[0], run: (w: World) => Promise<void>): Promise<void> {
  const w = await world(options);
  try {
    await run(w);
  } finally {
    await w.close();
  }
}

describe("WhatsApp agent authorization under file faults", () => {
  it("lets the saved reply go out after a start when nothing is revoked, so the checks below can see a message", () =>
    inWorld({ record: OWED_RECORD, grant: true, thread: "ready" }, async (w) => {
      w.start();
      await until(() => w.attempts.length === 1, "the saved reply");
      await w.drive();
      expect(w.violations).toEqual([]);
      expect(w.attempts).toEqual([PERSON]);
    }));

  it("lets a new person's first reply go out only with a grant that outlives a power loss", () =>
    inWorld({ record: { state: "waiting_first_message" }, grant: false, thread: "none" }, async (w) => {
      w.start();
      await w.polling();
      w.push({ type: "text", text: { body: "Hello" } });
      await until(() => w.sends.length === 1, "the turn");
      w.answer();
      await until(() => w.attempts.length === 1, "the reply");
      expect(w.violations).toEqual([]);
    }));

  it("sends nothing to a person whose saved state came back from an old copy until WhatsApp confirms them", () =>
    inWorld({ record: OWED_RECORD, grant: true, thread: "ready" }, async (w) => {
      w.truth.refused = true;
      w.start();
      await until(() => w.refusals.statuses > 0, "the check of the person");
      await w.drive();
      expect(w.attempts).toEqual([]);
      expect(w.violations).toEqual([]);
    }));

  describe.concurrent("each file step of each change, failed once and from there on", () => {
    for (const change of SCENARIOS) {
      it(`keeps every message authorized when ${change.name}`, { timeout: 300_000 }, async () => {
        const failed: string[] = [];
        const faults = await faultsOf(change);
        expect(faults.length).toBeGreaterThan(1);
        const kinds = [...new Set(faults.flatMap((fault) => (fault ? [fault.kind] : [])))].sort().join(", ");
        console.info(`${change.name}: ${faults.length - 1} fault cases (${kinds})`);
        for (const fault of faults) {
          const { violations } = await play(change, fault);
          const label = fault ? `${fault.sticky ? "every" : `#${fault.nth}`} ${fault.step} of ${fault.kind}` : "no fault";
          for (const violation of violations) failed.push(`${label}: ${violation}`);
        }
        expect(failed).toEqual([]);
      });
    }
  });
});
