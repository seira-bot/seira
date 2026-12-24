// A hand-off that starts only when earlier hand-offs of the same goal are done.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import { checkInvariants } from "./invariants.ts";
import { Runtime } from "./runtime.ts";
import { openRuntimeStore, type RuntimeStore } from "./store.ts";
import type { Assignment, EnqueueRequest, Limits, RunInput, RunResult, TurnRunner } from "./types.ts";
import { WAITS_FOR_MAX } from "./waits-for.ts";

const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) removeTempDir(dir); });

function world(options: { limits?: Partial<Limits>; store?: RuntimeStore; ports?: Partial<TurnRunner>; at?: number } = {}) {
  const store = options.store ?? openRuntimeStore(":memory:");
  const clock = { t: options.at ?? 1_000_000, now() { return this.t; }, monotonic() { return this.t; } };
  const runs: Array<{ a: Assignment; input: RunInput }> = [];
  const parks: Array<{ a: Assignment; question: string }> = [];
  const open = new Map<string, (result: RunResult) => void>();
  const runner: TurnRunner = {
    validate: () => undefined, canStart: () => true, report: () => {}, changed: () => {},
    park: (a, question) => { parks.push({ a, question }); },
    run: (a, input) => { runs.push({ a, input }); return new Promise(resolve => open.set(a.id, resolve)); },
    names: a => ({ requester: a.requester.botId ?? "Ana", assignee: a.assignee.botId, person: "Ana" }),
    ...options.ports,
  };
  const runtime = new Runtime(store, runner, { clock, limits: options.limits ?? {}, log: () => {} });
  runtime.open();
  const root = (id = "goal", over: { goalRunId?: string } = {}) => runtime.begin({ id, origin: { kind: "person", source: "chat", quote: "Launch it" }, requester: { kind: "person", threadId: `${id}-chat` },
    assignee: { botId: "lead", destination: { kind: "standing_thread", threadId: `${id}-chat` } }, brief: "Launch it", level: "auto", ...over });
  const request = (parentId: string, botId: string, waitsFor?: string[], over: Partial<EnqueueRequest> = {}): EnqueueRequest => ({
    parentId, origin: { kind: "person", source: "chat" }, requester: { kind: "bot_turn", botId: "lead", threadId: "goal-chat" },
    assignee: { botId, destination: { kind: "work_thread", threadId: `${botId}-work` } }, brief: `Do your part, ${botId}`, levels: { own: "ask" }, ...(waitsFor ? { waitsFor } : {}), ...over });
  const hand = (...args: Parameters<typeof request>): string => {
    const result = runtime.enqueue(request(...args));
    if (!result.ok) throw new Error(result.reason);
    return result.assignment.id;
  };
  const refusal = (...args: Parameters<typeof request>): string => {
    const result = runtime.enqueue(request(...args));
    return result.ok ? "sent" : result.reason;
  };
  const end = async (id: string, result: RunResult = { kind: "completed", text: "done" }) => {
    open.get(id)!(result); open.delete(id);
    await flush();
    runtime.tick();
  };
  const status = (id: string) => store.get(id)?.status;
  const ran = () => runs.map(run => run.a.assignee.botId);
  const sound = () => expect(checkInvariants(store, { running: new Set(open.keys()), parked: new Set(parks.map(park => park.a.id)) })).toEqual([]);
  return { store, clock, runtime, runs, parks, root, hand, refusal, end, status, ran, sound };
}
const failed: RunResult = { kind: "failed", text: "No access", outcome: "provider_error" } as RunResult;

describe("work that waits for earlier hand-offs", () => {
  it("starts a chain of three one after the other, each as a normal first turn", async () => {
    const w = world(); w.root();
    const a = w.hand("goal", "a"), b = w.hand("goal", "b", [a]), c = w.hand("goal", "c", [b]);
    w.runtime.end("goal", { ok: true, text: "" });
    w.runtime.tick();
    expect(w.ran()).toEqual(["a"]);
    await w.end(a);
    expect(w.ran()).toEqual(["a", "b"]);
    expect(w.status(c)).toBe("queued");
    await w.end(b);
    expect(w.ran()).toEqual(["a", "b", "c"]);
    expect(w.runs.map(run => run.input.turn)).toEqual(["first", "first", "first"]);
    await w.end(c);
    expect(w.ran()).toEqual(["a", "b", "c", "lead"]);
    w.sound();
  });

  it("starts only when both of two are done, whichever comes first", async () => {
    const w = world(); w.root();
    const a = w.hand("goal", "a"), b = w.hand("goal", "b"), c = w.hand("goal", "c", [a, b, a]);
    w.runtime.tick();
    await w.end(b);
    expect(w.status(c)).toBe("queued");
    await w.end(a);
    expect(w.status(c)).toBe("running");
    w.sound();
  });

  it.each([["fails", (w: ReturnType<typeof world>, a: string) => w.end(a, failed)], ["is stopped", async (w: ReturnType<typeof world>, a: string) => { w.runtime.cancel(a, "Stopped"); w.runtime.tick(); }]])(
    "does not start when the earlier one %s: it asks the person", async (_name, lose) => {
      const w = world({ ports: { blockedQuestion: (_a, lost) => `Not done: ${lost.map(one => one?.assignee.botId).join()}` } }); w.root();
      const a = w.hand("goal", "a"), b = w.hand("goal", "b", [a]), c = w.hand("goal", "c", [b]);
      w.runtime.tick();
      await lose(w, a);
      expect(w.status(b)).toBe("needs_input");
      expect(w.parks).toEqual([expect.objectContaining({ question: "Not done: a" })]);
      expect(w.status(c)).toBe("queued");
      w.runtime.tick(); w.runtime.tick();
      expect(w.ran()).toEqual(["a"]);
      w.sound();
    });

  it("is started by the person only, and never by a bot (security)", async () => {
    const w = world(); w.root();
    const a = w.hand("goal", "a"), b = w.hand("goal", "b", [a]), c = w.hand("goal", "c", [b]);
    w.runtime.tick();
    await w.end(a, failed);
    expect(w.runtime.answer(b, "go on", { kind: "bot", botId: "lead" })).toBe(false);
    expect(w.runtime.answer(b, "go on", { kind: "default" })).toBe(false);
    w.runtime.tick();
    expect(w.ran()).toEqual(["a"]);
    expect(w.runtime.answer(b, undefined)).toBe(true);
    w.runtime.tick();
    expect(w.ran()).toEqual(["a", "b"]);
    expect(w.runs[1]!.input.turn).toBe("first");
    await w.end(b);
    expect(w.status(c)).toBe("running");
    w.sound();
  });

  it("carries what the person typed into its first turn", async () => {
    const w = world(); w.root();
    const a = w.hand("goal", "a"), b = w.hand("goal", "b", [a]);
    w.runtime.tick();
    await w.end(a, failed);
    w.runtime.answer(b, "Use last month's list");
    w.runtime.tick();
    expect(w.runs[1]!.input.turn).toBe("first");
    expect(w.runs[1]!.input.envelope).toContain("Use last month's list");
  });

  it("asks about the next one too when the person closes it", async () => {
    const w = world(); w.root();
    const a = w.hand("goal", "a"), b = w.hand("goal", "b", [a]), c = w.hand("goal", "c", [b]);
    w.runtime.tick();
    await w.end(a, failed);
    w.runtime.cancel(b, "The person closed it");
    w.runtime.tick();
    expect([w.status(b), w.status(c)]).toEqual(["cancelled", "needs_input"]);
    expect(w.ran()).toEqual(["a"]);
  });

  it("refuses a loop: work the requesting turn itself runs for, directly or through another wait", async () => {
    const w = world(); w.root();
    const a = w.hand("goal", "a"), b = w.hand("goal", "b", [a]);
    w.runtime.tick();
    expect(w.refusal(a, "x", [a])).toContain("each would wait for the other");
    expect(w.refusal(a, "x", [b])).toContain("each would wait for the other");
    expect(w.refusal(a, "x", ["goal"])).toContain("each would wait for the other");
    expect(w.store.all({ rootId: "goal" })).toHaveLength(3);
  });

  it("refuses a loop through work that another one handed out (security)", () => {
    const w = world(); w.root();
    const p = w.hand("goal", "p"), e = w.hand("goal", "e");
    w.runtime.tick();
    w.hand(e, "d", [p]);
    expect(w.refusal(p, "n", [e])).toContain("each would wait for the other");
  });

  it("refuses work of another goal and unknown work in the same words, and takes a step of the same goal run", () => {
    const w = world(); w.root(); w.root("other"); w.root("step1", { goalRunId: "run" }); w.root("step2", { goalRunId: "run" });
    const other = w.hand("other", "a"), step = w.hand("step1", "s");
    const said = (id: string) => w.refusal("goal", "b", [id]).replace(id, "ID");
    expect(said(other)).toContain("not an earlier hand-off of this goal");
    expect(said("as_none")).toBe(said(other));
    expect(w.refusal("step2", "b", [step])).toBe("sent");
  });

  it("refuses a wait for work that already failed, a one-way notice that waits, and too many ids", async () => {
    const w = world(); w.root();
    const a = w.hand("goal", "a"), done = w.hand("goal", "d");
    w.runtime.tick();
    await w.end(a, failed);
    await w.end(done);
    expect(w.refusal("goal", "b", [a])).toContain("already ended without being done");
    expect(w.refusal("goal", "b", [done], { mode: "notify" })).toContain("one-way notice");
    expect(w.refusal("goal", "b", Array.from({ length: WAITS_FOR_MAX + 1 }, (_, i) => `as_${i}`))).toContain(`at most ${WAITS_FOR_MAX}`);
    expect(w.refusal("goal", "b", [done])).toBe("sent");
  });

  it("still waits after a restart, and starts when the earlier one is done", async () => {
    const dir = mkdtempSync(join(tmpdir(), "seira-waits-for-")); dirs.push(dir);
    const file = join(dir, "runtime.db");
    const before = world({ store: openRuntimeStore(file) }); before.root();
    const a = before.hand("goal", "a"), b = before.hand("goal", "b", [a], { levels: { own: "auto", chief: "auto" }, driverKind: "claudeAgent" });
    before.runtime.end("goal", { ok: true, text: "" });
    before.runtime.tick();
    before.store.close();
    const w = world({ store: openRuntimeStore(file), at: 2_000_000 });
    w.runtime.tick();
    expect(w.ran()).toEqual(["a"]);
    expect(w.store.get(b)).toMatchObject({ status: "queued", waitsFor: [a] });
    await w.end(a);
    expect(w.ran()).toEqual(["a", "b"]);
    w.store.close();
  });

  it("starts at the level of now, not of when it was handed out (security)", async () => {
    let own: "auto" | "ask" = "auto";
    const w = world({ ports: { startLate: () => ({ levels: { own } }) } }); w.root();
    const a = w.hand("goal", "a"), b = w.hand("goal", "b", [a], { levels: { own: "auto" } });
    expect(w.store.get(b)?.level).toBe("auto");
    w.runtime.tick();
    own = "ask";
    await w.end(a);
    expect(w.runs[1]!.input.level).toBe("ask");
    w.sound();
  });

  it("is refused at its start when a limit no longer allows it, also when the person starts it (security)", async () => {
    let limit: string | undefined;
    const w = world({ ports: { startLate: () => limit ?? { levels: { own: "ask" } } } }); w.root();
    const a = w.hand("goal", "a"), b = w.hand("goal", "b", [a]), x = w.hand("goal", "x"), y = w.hand("goal", "y", [x]);
    w.runtime.tick();
    limit = "This bot is on hold";
    await w.end(a);
    expect(w.store.get(b)).toMatchObject({ status: "failed", outcome: "refused", outcomeDetail: "This bot is on hold" });
    await w.end(x, failed);
    w.runtime.answer(y, undefined); w.runtime.tick();
    expect(w.store.get(y)).toMatchObject({ status: "failed", outcome: "refused" });
    expect(w.ran()).toEqual(["a", "x"]);
  });

  it("starts nothing while the check at its start throws (security)", async () => {
    const w = world({ ports: { startLate: () => { throw new Error("no store"); } } }); w.root();
    const a = w.hand("goal", "a"), b = w.hand("goal", "b", [a]);
    w.runtime.tick();
    await w.end(a);
    expect(w.status(b)).toBe("queued");
    expect(w.ran()).toEqual(["a"]);
  });

  it("asks the person when the record of the earlier one is gone or cannot be read", () => {
    const store = openRuntimeStore(":memory:");
    let lost: string | undefined;
    const w = world({ store: { ...store, get: (id) => { if (id === lost) throw new Error("unreadable"); return store.get(id); } } }); w.root();
    const a = w.hand("goal", "a"), b = w.hand("goal", "b", [a]);
    w.runtime.cancel(a, "Stopped");
    lost = a;
    w.runtime.tick();
    expect(w.status(b)).toBe("needs_input");
  });

  it("does not expire in the queue while it waits, and gets the whole window after that", async () => {
    let free = true;
    const w = world({ limits: { queueMs: 1_000, stallMs: 1e9, turnStallMs: 1e9 }, ports: { canStart: () => free } }); w.root();
    const a = w.hand("goal", "a"), b = w.hand("goal", "b", [a]);
    w.runtime.tick();
    w.clock.t += 5_000; w.runtime.tick();
    expect(w.status(b)).toBe("queued");
    free = false;
    await w.end(a);
    w.clock.t += 900; w.runtime.tick();
    expect(w.status(b)).toBe("queued");
    w.clock.t += 200; w.runtime.tick();
    expect(w.store.get(b)).toMatchObject({ status: "failed", outcome: "expired" });
  });

  it("takes no Chief's level at its start when no Chief handed the work on (security)", async () => {
    const w = world({ ports: { startLate: () => ({ levels: { own: "ask", chief: "full" }, driverKind: "claudeAgent" }) } }); w.root();
    const a = w.hand("goal", "a"), b = w.hand("goal", "b", [a]);
    w.runtime.end("goal", { ok: true, text: "" });
    w.runtime.tick();
    await w.end(a);
    expect(w.store.get(b)).toMatchObject({ status: "running", level: "ask", levelSource: "own" });
  });

  it("does not hide a stall of its own tree while it waits", async () => {
    const w = world({ limits: { stallMs: 1_000, turnStallMs: 1e9, inputWaitMs: Infinity } }); w.root("step1", { goalRunId: "run" }); w.root("step2", { goalRunId: "run" });
    const other = w.hand("step1", "a"), own = w.hand("step2", "o"), b = w.hand("step2", "b", [other, own]);
    w.runtime.end("step2", { ok: true, text: "" });
    w.runtime.tick();
    await w.end(other, { kind: "needs_input", question: "Which list?" } as RunResult); // so only its own tree can stall
    w.clock.t += 5_000; w.runtime.tick();
    expect(w.store.get("step2")).toMatchObject({ status: "failed", outcome: "stalled" });
    expect(w.status(b)).not.toBe("queued");
  });

  it("is not stalled, and keeps nothing awake, while it waits for another step of its goal that waits on the person", async () => {
    const w = world({ limits: { stallMs: 1_000, turnStallMs: 1e9, queueMs: 1_000, inputWaitMs: Infinity } }); w.root("step1", { goalRunId: "run" }); w.root("step2", { goalRunId: "run" });
    const a = w.hand("step1", "a"), b = w.hand("step2", "b", [a]);
    w.runtime.end("step1", { ok: true, text: "" }); w.runtime.end("step2", { ok: true, text: "" });
    w.runtime.tick();
    await w.end(a, { kind: "needs_input", question: "Which list?" } as RunResult);
    if (w.runs.length > 1) await w.end("step1");
    expect(w.runtime.pace()).toBe("parked");
    w.clock.t += 5_000; w.runtime.tick();
    expect(w.status(b)).toBe("queued");
  });
});
