import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { WaAgentError } from "./client.ts";
import type { WaInboundMessage, WaUpdates } from "./client.ts";
import { createWhatsAppAgentPoller } from "./poller.ts";
import { WhatsAppAgentStore } from "./store.ts";
import type { WhatsAppAgentRecord, WhatsAppAgentState } from "./store.ts";

const BOT = "bot-1";
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Call = { offset?: string; fromStart?: boolean; timeout: number; limit?: number };
type Step = WaUpdates | Error;

const updates = (nextOffset: string | null, messages: WaInboundMessage[] = [], statuses: WaUpdates["statuses"] = []): WaUpdates => ({ messages, statuses, nextOffset });
const text = (id: string, body: string): WaInboundMessage => ({ from: "user:1000001", id, type: "text", text: { body } });
const unreachable = () => new WaAgentError("unreachable", "WhatsApp could not be reached");
const conflict = () => new WaAgentError("used_elsewhere", "WhatsApp answered 409 (code 1752041)", { status: 409, code: 1752041 });
const rejected = () => new WaAgentError("key_rejected", "WhatsApp answered 400 (code 100)", { status: 400, code: 100 });

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 2000 && !done(); i += 1) await new Promise((resolve) => setImmediate(resolve));
  expect(done()).toBe(true);
}

function setup(options: { steps: Step[]; record?: Partial<WhatsAppAgentRecord>; holdSleep?: boolean; onMessages?: (messages: WaInboundMessage[]) => Promise<boolean>; onPolled?: () => void; onKeyRejected?: () => void }) {
  const dir = mkdtempSync(join(tmpdir(), "wa-poller-"));
  dirs.push(dir);
  const store = new WhatsAppAgentStore(dir);
  store.put({ botId: BOT, key: "test-key-1234", keyTail: "1234", state: "connected", count: 0, connectedAt: 1, ...options.record });
  const calls: Call[] = [];
  const steps = [...options.steps];
  const sleeps: number[] = [];
  const states: WhatsAppAgentState[] = [];
  const client = {
    pollUpdates(input: Call & { signal?: AbortSignal }): Promise<WaUpdates> {
      calls.push({ ...(input.offset !== undefined ? { offset: input.offset } : {}), ...(input.fromStart ? { fromStart: true } : {}), timeout: input.timeout, ...(input.limit !== undefined ? { limit: input.limit } : {}) });
      const step = steps.shift();
      if (step instanceof Error) return Promise.reject(step);
      if (step) return Promise.resolve(step);
      return new Promise((_resolve, reject) => {
        input.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    },
  };
  const poller = createWhatsAppAgentPoller({
    botId: BOT,
    client,
    store,
    onMessages: options.onMessages ?? (async () => true),
    onState: (state) => states.push(state),
    ...(options.onPolled ? { onPolled: options.onPolled } : {}),
    ...(options.onKeyRejected ? { onKeyRejected: options.onKeyRejected } : {}),
    sleep: (ms, signal) => {
      sleeps.push(ms);
      if (!options.holdSleep) return Promise.resolve();
      return new Promise<void>((resolve) => {
        if (signal.aborted) return resolve();
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    },
    random: () => 0.5,
  });
  return { poller, store, calls, sleeps, states };
}

describe("whatsapp agent poller", () => {
  it("polls from the start first, then with the saved next offset", async () => {
    const { poller, store, calls } = setup({ steps: [updates("7", [text("m1", "hi")])] });
    poller.start();
    await until(() => calls.length === 2);
    await poller.stop();
    expect(calls[0]).toEqual({ fromStart: true, timeout: 0, limit: 50 });
    expect(calls[1]).toEqual({ offset: "7", timeout: 25, limit: 50 });
    expect(store.get(BOT)?.offset).toBe("7");
  });

  it("skips a message sent long before the key was connected and still saves the offset", async () => {
    const seen: string[][] = [];
    const at = (seconds: number) => String(1_000_000_000 + seconds);
    const { poller, store, calls } = setup({
      record: { connectedAt: 1_000_000_000_000 },
      steps: [updates("9", [{ ...text("old", "a"), timestamp: at(-120) }, { ...text("recent", "b"), timestamp: at(-10) }, text("none", "c")])],
      onMessages: async (messages) => { seen.push(messages.map((message) => message.id)); return true; },
    });
    poller.start();
    await until(() => calls.length === 2);
    await poller.stop();
    expect(seen).toEqual([["recent", "none"]]);
    expect(store.get(BOT)?.offset).toBe("9");
  });

  it("backs off and keeps polling when the saved state cannot be written", async () => {
    const { poller, store, calls, sleeps } = setup({ steps: [updates("7"), updates("8")] });
    const patch = store.patch.bind(store);
    let failed = false;
    store.patch = ((id, change) => {
      if (!failed && "offset" in change) { failed = true; throw new Error("disk full"); }
      return patch(id, change);
    }) as typeof store.patch;
    poller.start();
    await until(() => calls.length === 3);
    await poller.stop();
    expect(sleeps.length).toBeGreaterThan(0);
    expect(calls[2]?.offset).toBe("8");
    expect(store.get(BOT)?.offset).toBe("8");
  });

  it("keeps the offset on a 204 answer", async () => {
    const { poller, store, calls } = setup({ steps: [updates("7"), updates(null)], record: {} });
    poller.start();
    await until(() => calls.length === 3);
    await poller.stop();
    expect(calls.map((call) => call.offset)).toEqual([undefined, "7", "7"]);
    expect(store.get(BOT)?.offset).toBe("7");
  });

  it("saves the offset for a batch of statuses only", async () => {
    const { poller, store, calls } = setup({ steps: [updates("12", [], [{ id: "w1", status: "delivered" }])] });
    poller.start();
    await until(() => calls.length === 2);
    await poller.stop();
    expect(store.get(BOT)?.offset).toBe("12");
  });

  it("hands the messages to onMessages in order and waits for it before it saves the offset", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const seen: string[][] = [];
    const { poller, store, calls } = setup({
      steps: [updates("9", [text("m1", "a"), text("m2", "b")])],
      onMessages: async (messages) => {
        seen.push(messages.map((message) => message.id));
        await gate;
        return true;
      },
    });
    poller.start();
    await until(() => seen.length === 1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(store.get(BOT)?.offset).toBeUndefined();
    expect(calls).toHaveLength(1);
    release();
    await until(() => calls.length === 2);
    await poller.stop();
    expect(seen).toEqual([["m1", "m2"]]);
    expect(store.get(BOT)?.offset).toBe("9");
  });

  it("keeps the offset while a batch is not settled, polls it again from there, and never says the agent is unreachable", async () => {
    let answers = [false, false, true];
    const seen: string[][] = [];
    const { poller, store, calls, sleeps, states } = setup({
      record: { offset: "4" },
      steps: [updates("9", [text("m1", "a")]), updates("9", [text("m1", "a")]), updates("9", [text("m1", "a")])],
      onMessages: async (messages) => {
        seen.push(messages.map((message) => message.id));
        const [answer, ...rest] = answers;
        answers = rest;
        if (!answer) expect(store.get(BOT)?.offset).toBe("4");
        return answer ?? true;
      },
    });
    poller.start();
    await until(() => calls.length === 4);
    await poller.stop();
    expect(calls.slice(0, 3).map((call) => call.offset)).toEqual(["4", "4", "4"]);
    expect(seen).toEqual([["m1"], ["m1"], ["m1"]]);
    expect(sleeps).toEqual([1000, 2000]);
    expect(states).toEqual([]);
    expect(store.get(BOT)?.offset).toBe("9");
  });

  it("says the key works after an answered poll, before it hands on the messages", async () => {
    const order: string[] = [];
    const { poller, calls } = setup({ steps: [unreachable(), updates("7", [text("m1", "hi")])], onMessages: async () => { order.push("messages"); return true; }, onPolled: () => order.push("polled") });
    poller.start();
    await until(() => calls.length === 3);
    await poller.stop();
    expect(order).toEqual(["polled", "messages"]);
    expect(calls.map((call) => call.timeout)).toEqual([0, 0, 25]);
  });

  it("reports a refused key even when its state cannot be saved", async () => {
    const rejected = vi.fn();
    const { poller, store, calls } = setup({ steps: [new WaAgentError("key_rejected", "no")], onKeyRejected: rejected });
    store.patch = () => { throw new Error("disk full"); };
    poller.start();
    await until(() => !poller.running());
    expect(calls).toHaveLength(1);
    expect(rejected).toHaveBeenCalledTimes(1);
  });

  it("keeps the old offset when the poller stops while a batch is handled, so the batch comes again", async () => {
    let stopping: Promise<void> = Promise.resolve();
    const { poller, store } = setup({
      record: { offset: "5" },
      steps: [updates("9", [text("m1", "a")])],
      onMessages: async () => { stopping = poller.stop(); return true; },
    });
    poller.start();
    await until(() => !poller.running());
    await stopping;
    expect(store.get(BOT)?.offset).toBe("5");
  });

  it("keeps the offset when onMessages throws, polls the batch again, and logs no detail", async () => {
    const lines: string[] = [];
    const dir = mkdtempSync(join(tmpdir(), "wa-poller-"));
    dirs.push(dir);
    const store = new WhatsAppAgentStore(dir);
    store.put({ botId: BOT, key: "test-key-1234", keyTail: "1234", state: "connected", count: 0, connectedAt: 1 });
    const steps: Step[] = [updates("5", [text("m1", "secret text")]), updates("5", [text("m1", "secret text")])];
    const calls: Call[] = [];
    let throws = 0;
    const poller = createWhatsAppAgentPoller({
      botId: BOT,
      store,
      client: {
        pollUpdates: (input) => {
          calls.push({ timeout: input.timeout, ...(input.fromStart ? { fromStart: true } : {}), ...(input.offset !== undefined ? { offset: input.offset } : {}) });
          const step = steps.shift();
          if (step && !(step instanceof Error)) return Promise.resolve(step);
          return new Promise((_resolve, reject) => input.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
        },
      },
      onMessages: async () => {
        throws += 1;
        if (throws === 1) throw new Error("boom secret text");
        return true;
      },
      sleep: () => Promise.resolve(),
      log: (line) => lines.push(line),
    });
    poller.start();
    await until(() => calls.length === 3);
    await poller.stop();
    expect(calls.map((call) => call.offset ?? (call.fromStart ? "start" : "none"))).toEqual(["start", "start", "5"]);
    expect(throws).toBe(2);
    expect(store.get(BOT)?.offset).toBe("5");
    expect(lines).toHaveLength(1);
    expect(lines.join(" ")).not.toMatch(/secret|boom|5/);
  });

  it("keeps the state after one or two conflicts, and the next success resets the count", async () => {
    const { poller, store, calls, sleeps, states } = setup({ steps: [conflict(), conflict(), updates("3"), conflict(), conflict()] });
    poller.start();
    await until(() => calls.length === 6);
    await poller.stop();
    expect(store.get(BOT)?.state).toBe("connected");
    expect(states).toEqual([]);
    expect(sleeps).toEqual([2000, 2000, 2000, 2000]);
  });

  it("stops with used_elsewhere after three conflicts in a row", async () => {
    const { poller, store, calls, states } = setup({ steps: [conflict(), conflict(), conflict(), updates("1")] });
    poller.start();
    await until(() => !poller.running());
    expect(calls).toHaveLength(3);
    expect(store.get(BOT)?.state).toBe("used_elsewhere");
    expect(states).toEqual(["used_elsewhere"]);
  });

  it("stops with key_rejected when the key is refused", async () => {
    const { poller, store, calls, states } = setup({ steps: [rejected(), updates("1")] });
    poller.start();
    await until(() => !poller.running());
    expect(calls).toHaveLength(1);
    expect(store.get(BOT)?.state).toBe("key_rejected");
    expect(states).toEqual(["key_rejected"]);
  });

  it("backs off 2, 4, 8 s, turns unreachable after three failures, and returns to the earlier state", async () => {
    const { poller, store, calls, sleeps, states } = setup({ steps: [unreachable(), unreachable(), unreachable(), updates("4")] });
    poller.start();
    await until(() => calls.length === 5);
    await poller.stop();
    expect(sleeps).toEqual([2000, 4000, 8000]);
    expect(states).toEqual(["unreachable", "connected"]);
    expect(store.get(BOT)?.state).toBe("connected");
    expect(calls[4]?.offset).toBe("4");
  });

  it("does not turn unreachable after two failures", async () => {
    const { poller, store, calls, states } = setup({ steps: [unreachable(), new Error("socket"), updates("2")] });
    poller.start();
    await until(() => calls.length === 4);
    await poller.stop();
    expect(states).toEqual([]);
    expect(store.get(BOT)?.state).toBe("connected");
  });

  it("restores waiting_first_message when that was the earlier state", async () => {
    const { poller, store, calls } = setup({
      steps: [unreachable(), unreachable(), unreachable(), updates(null)],
      record: { state: "waiting_first_message" },
    });
    poller.start();
    await until(() => calls.length === 5);
    await poller.stop();
    expect(store.get(BOT)?.state).toBe("waiting_first_message");
  });

  it("leaves a saved unreachable state for connected or waiting after the first success", async () => {
    const { poller, store, calls } = setup({ steps: [updates(null)], record: { state: "unreachable", creatorId: "user:1000001" } });
    poller.start();
    await until(() => calls.length === 2);
    await poller.stop();
    expect(store.get(BOT)?.state).toBe("connected");
  });

  it("caps the backoff at 60 s and applies the jitter factor", async () => {
    const { poller, calls, sleeps } = setup({ steps: Array.from({ length: 8 }, unreachable) });
    poller.start();
    await until(() => calls.length === 9);
    await poller.stop();
    expect(sleeps).toEqual([2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);
  });

  it("scales the wait by 0.8 to 1.2", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wa-poller-"));
    dirs.push(dir);
    const store = new WhatsAppAgentStore(dir);
    store.put({ botId: BOT, key: "test-key-1234", keyTail: "1234", state: "connected", count: 0, connectedAt: 1 });
    const sleeps: number[] = [];
    let calls = 0;
    const randoms = [0, 1];
    const poller = createWhatsAppAgentPoller({
      botId: BOT,
      store,
      client: {
        pollUpdates: (input) => {
          calls += 1;
          if (calls <= 2) return Promise.reject(unreachable());
          return new Promise((_resolve, reject) => input.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
        },
      },
      onMessages: async () => true,
      sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); },
      random: () => randoms.shift() ?? 0.5,
    });
    poller.start();
    await until(() => calls === 3);
    await poller.stop();
    expect(sleeps[0]).toBeCloseTo(1600, 6);
    expect(sleeps[1]).toBeCloseTo(4800, 6);
  });

  it("ends a backoff wait at once on wake()", async () => {
    const { poller, calls, sleeps } = setup({ steps: [unreachable(), updates("6")], holdSleep: true });
    poller.start();
    await until(() => sleeps.length === 1);
    expect(calls).toHaveLength(1);
    poller.wake();
    await until(() => calls.length === 3);
    await poller.stop();
    expect(calls[2]?.offset).toBe("6");
  });

  it("aborts a held poll on stop() without a state change", async () => {
    const { poller, store, calls, states } = setup({ steps: [] });
    poller.start();
    await until(() => calls.length === 1);
    expect(poller.running()).toBe(true);
    await poller.stop();
    expect(poller.running()).toBe(false);
    expect(store.get(BOT)?.state).toBe("connected");
    expect(states).toEqual([]);
  });

  it("stop() ends a backoff wait without a state change", async () => {
    const { poller, store, sleeps, states } = setup({ steps: [unreachable()], holdSleep: true });
    poller.start();
    await until(() => sleeps.length === 1);
    await poller.stop();
    expect(poller.running()).toBe(false);
    expect(store.get(BOT)?.state).toBe("connected");
    expect(states).toEqual([]);
  });

  it("ignores a no-op start() and can start again after stop()", async () => {
    const { poller, calls } = setup({ steps: [] });
    poller.start();
    poller.start();
    await until(() => calls.length === 1);
    await poller.stop();
    poller.start();
    await until(() => calls.length === 2);
    await poller.stop();
    expect(poller.running()).toBe(false);
  });

  it("never sends the offset 0 to the client", async () => {
    const { poller, calls } = setup({ steps: [updates(null)], record: { offset: "0" } as Partial<WhatsAppAgentRecord> });
    poller.start();
    await until(() => calls.length === 2);
    await poller.stop();
    expect(calls.every((call) => call.offset === undefined)).toBe(true);
  });
});
