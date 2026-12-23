import { afterEach, describe, expect, it, vi } from "vitest";

import { type EngineLiveVoiceEvent, type EngineLiveVoiceStart, type ProviderInstance, type RuntimeEvent, TurnAuthenticationRefusedError, TurnNotStartedError } from "../contracts.ts";
import { claudeAuthRecovery } from "../drivers/claude-auth-recovery.ts";
import { OPEN_GATE, withStartGate } from "./engine-starts.ts";

function engine() {
  const ran: string[] = [];
  const listeners = new Set<(event: RuntimeEvent) => void>();
  const running = { count: 0, held: false, stuck: false, ended: 0, go: () => {}, fail: (_error?: Error) => {}, closing: Promise.resolve(), turnId: "u", late: false, disposals: 0, stops: 0 };
  const counted = () => {
    running.count += 1;
    let open = true;
    return () => { if (open) { open = false; running.count -= 1; running.ended += 1; } };
  };
  let voiceEvent: (event: EngineLiveVoiceEvent) => void = () => {};
  const instance = withStartGate({
    adapter: {
      sendTurn: async ({ text }: { text: string }) => { if (text === "fails") throw new Error("no engine"); if (text === "waits") await new Promise<void>((go, fail) => { running.go = go; running.fail = (error = new Error("no engine")) => fail(error); }); ran.push(`turn ${text}`); return { turnId: running.turnId }; },
      hasSession: () => running.late,
      stopAll: async () => { running.stops += 1; },
      onEvent: (listener: (event: RuntimeEvent) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
      cacheKeepWarm: { ping: async () => { ran.push("ping"); return { ok: false, reason: "x" }; }, hold: () => true, compact: async () => { ran.push("compact"); return { ok: false, reason: "x" }; } },
    },
    dispose: async () => { running.disposals += 1; if (running.stuck) throw new Error("still open"); await running.closing; listeners.clear(); },
    generateText: async (prompt: string) => { ran.push(`text ${prompt}`); return prompt; },
    generateMemoryText: async (prompt: string) => { ran.push(`memory ${prompt}`); return prompt; },
    reviewPermission: async () => { ran.push("review"); return "ok"; },
    startLiveVoice: async (input: EngineLiveVoiceStart) => { voiceEvent = input.onEvent; ran.push("voice"); return { sdp: "answer", appendText() {}, appendSpeech() {}, stop: async () => {} }; },
  } as unknown as ProviderInstance, { enter: () => { if (running.held) throw new Error("held"); return counted(); }, already: () => counted(), held: () => running.held });
  const started = (threadId: string, turnId: string) => { for (const listener of listeners) listener({ type: "turn.started", threadId, turnId } as RuntimeEvent); };
  const completed = async (threadId: string, turnId: string | null = "u") => {
    for (const listener of listeners) listener({ type: "turn.completed", threadId, ...(turnId === null ? {} : { turnId }), ok: true } as RuntimeEvent);
    await Promise.resolve();
  };
  const turn = (threadId: string, text = "hi") => instance.adapter.sendTurn({ threadId, text } as never);
  const voice = () => instance.startLiveVoice!({ onEvent() {} } as unknown as EngineLiveVoiceStart);
  return { instance, ran, running, started, completed, turn, voice, voiceEvent: (event: EngineLiveVoiceEvent) => voiceEvent(event) };
}

afterEach(() => { vi.useRealTimers(); });

describe("the check at an engine's start", () => {
  it("lets no kind of engine work start while this copy is held", async () => {
    const { instance, ran, running, turn, voice } = engine();
    running.held = true;
    const warm = instance.adapter.cacheKeepWarm!;
    for (const start of [() => turn("t"), () => instance.generateText!("a"), () => instance.generateMemoryText!("b"), () => instance.reviewPermission!("c"), voice,
      () => warm.ping("t"), () => warm.compact!("t", { instructions: "" })]) await expect(start()).rejects.toThrow("held");
    expect(ran).toEqual([]);
    expect(running.count).toBe(0);
  });

  it("counts a turn until its engine completes it, and a refused one not at all", async () => {
    const { running, completed, turn } = engine();
    await turn("t1");
    await turn("t2");
    await expect(turn("t3", "fails")).rejects.toThrow("no engine");
    expect(running.count).toBe(2);
    await completed("t1");
    await completed("other");
    expect(running.count).toBe(1);
    await completed("t2");
    expect(running.count).toBe(0);
  });

  it("hands back the engine's own promise, so a turn's end cannot overtake its start", async () => {
    const sent = Promise.resolve({ turnId: "u" });
    const { adapter } = withStartGate({ adapter: { sendTurn: () => sent, onEvent: () => () => {} }, dispose: async () => {} } as unknown as ProviderInstance, OPEN_GATE);
    expect(adapter.sendTurn({ threadId: "t" } as never)).toBe(sent);
  });

  it("ends the count of turns that a disposed engine never completes, but not when disposing fails", async () => {
    const { instance, running, turn } = engine();
    await turn("t1");
    await turn("t2");
    running.stuck = true;
    await expect(instance.dispose()).rejects.toThrow("still open");
    expect(running.count).toBe(2);
    running.stuck = false;
    await instance.dispose();
    expect(running.count).toBe(0);
  });

  it("keeps counting a turn that is still starting when its engine is disposed", async () => {
    vi.useFakeTimers();
    const { instance, running, turn } = engine();
    await turn("t1");
    const starting = turn("t2", "waits");
    await instance.dispose();
    expect(running.count).toBe(1);
    running.late = true;
    running.go();
    await starting;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(running.count, "its engine runs, and nothing reports its end").toBe(1);
    expect(running.disposals, "the late engine is stopped again").toBeGreaterThan(2);
    running.late = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(running.count, "its engine is gone").toBe(0);
  });

  it("keeps counting a turn that starts while its engine is still closing", async () => {
    const { instance, running, turn } = engine();
    await turn("t1");
    const starting = turn("t2", "waits");
    running.late = true;
    let closed = () => {};
    running.closing = new Promise<void>((go) => { closed = go; });
    const disposing = instance.dispose();
    running.go();
    await starting;
    closed();
    await disposing;
    expect(running.count).toBe(1);
  });

  it("keeps counting a new turn that waits while the stopped one before it ends", async () => {
    const { running, completed, turn } = engine();
    running.turnId = "stopped";
    await turn("t");
    running.turnId = "u";
    const next = turn("t", "waits");
    expect(running.count).toBe(2);
    await completed("t", "stopped");
    expect(running.count).toBe(1);
    running.go();
    await next;
    expect(running.count).toBe(1);
    await completed("t");
    expect(running.count).toBe(0);
  });

  it("counts a turn that an open session starts by itself, until that turn ends", async () => {
    const { running, started, completed, turn } = engine();
    await turn("t");
    started("t", "u");
    expect(running.count).toBe(1);
    started("t", "own");
    expect(running.count).toBe(2);
    await completed("t", "own");
    expect(running.count, "the other turn on the thread still runs").toBe(1);
    await completed("t");
    started("t", "later");
    expect(running.count).toBe(1);
    expect(running.stops).toBe(0);
  });

  it("tells a session's own turn from one whose start has not returned yet", async () => {
    const { running, started, completed, turn } = engine();
    const starting = turn("t", "waits");
    started("t", "own");
    started("t", "u");
    expect(running.count).toBe(1);
    running.go();
    await starting;
    expect(running.count).toBe(2);
    await completed("t");
    expect(running.count).toBe(1);
    await completed("t", "own");
    expect(running.count).toBe(0);
  });

  it("keeps counting a session's own turn when the start beside it fails, but not one that ended meanwhile", async () => {
    const { running, started, completed, turn } = engine();
    const starting = turn("t", "waits");
    started("t", "own");
    started("t", "short");
    await completed("t", "short");
    running.fail();
    await expect(starting).rejects.toThrow("no engine");
    expect(running.count).toBe(1);
    await completed("t", "own");
    expect(running.count).toBe(0);
  });

  it("counts nothing of a start that the engine refused after it had said that the turn began", async () => {
    const { running, started, completed, turn } = engine();
    const refused = turn("t", "waits"), refuse = running.fail;
    const next = turn("t", "waits");
    started("t", "u1");
    refuse(new TurnNotStartedError("u1", "signed out"));
    await expect(refused).rejects.toThrow("signed out");
    expect(running.count).toBe(1);
    running.turnId = "u2";
    running.go();
    await next;
    expect(running.count, "the start beside it does not take the refused turn for the session's own").toBe(1);
    await completed("t", "u2");
    expect(running.count).toBe(0);
  });

  it("counts nothing of a turn that Claude refused because nobody is signed in", async () => {
    const listeners = new Set<(event: RuntimeEvent) => void>(), base = { eventId: "e", provider: "claudeAgent", threadId: "t", turnId: "u", createdAt: new Date(0).toISOString() };
    const said = "Not logged in · Please run /login", seen: string[] = [];
    const recovery = claudeAuthRecovery((event) => { seen.push(event.type); for (const listener of listeners) listener(event); }, async () => true, () => false);
    let working = 0;
    const count = () => { working += 1; return () => { working -= 1; }; };
    const { adapter } = withStartGate({
      adapter: {
        onEvent: (listener: (event: RuntimeEvent) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
        sendTurn: (input: never) => recovery.send(input, async () => {
          recovery.emit({ ...base, type: "turn.started" });
          recovery.frame("t", { type: "assistant", error: "authentication_failed", is_api_error_message: true, message: { model: "<synthetic>", content: [{ type: "text", text: said }] } });
          recovery.emit({ ...base, type: "runtime.error", message: said, setup: true });
          recovery.frame("t", { type: "result", is_error: true });
          recovery.emit({ ...base, type: "turn.completed", ok: false, stopReason: "auth_required", cost: null });
          return { turnId: "u" };
        }),
      },
      dispose: async () => {},
    } as unknown as ProviderInstance, { enter: count, already: count, held: () => false });
    await expect(adapter.sendTurn({ threadId: "t", text: "hi", startupRecovery: true } as never)).rejects.toBeInstanceOf(TurnAuthenticationRefusedError);
    expect([seen, working]).toEqual([["turn.started"], 0]);
  });

  it("ends that count once the engine is gone, when the engine was disposed before the start failed", async () => {
    vi.useFakeTimers();
    const { instance, running, started, turn } = engine();
    const starting = turn("t", "waits");
    started("t", "own");
    await instance.dispose();
    running.late = true;
    running.fail();
    await expect(starting).rejects.toThrow("no engine");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(running.count).toBe(1);
    running.late = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(running.count).toBe(0);
  });

  it("counts no session's own turn that ended before the start beside it returned", async () => {
    const { running, started, completed, turn } = engine();
    const starting = turn("t", "waits");
    started("t", "own");
    await completed("t", "own");
    running.go();
    await starting;
    expect(running.count).toBe(1);
    await completed("t");
    expect(running.count).toBe(0);
  });

  it("ends every count of a thread whose engine reports an end without a turn", async () => {
    const { running, started, completed, turn } = engine();
    await turn("t");
    started("t", "own");
    await turn("other");
    await completed("t", null);
    expect(running.count).toBe(1);
  });

  it("does not stop a turn's engine because disposing failed before that turn began", async () => {
    vi.useFakeTimers();
    const { instance, running, turn } = engine();
    running.stuck = true;
    await expect(instance.dispose()).rejects.toThrow("still open");
    running.stuck = false;
    await turn("t");
    await vi.advanceTimersByTimeAsync(3_000);
    expect([running.count, running.disposals]).toEqual([1, 1]);
  });

  it("stops a session that begins a turn by itself while this copy is held, and counts it until it ends", async () => {
    const { running, started, completed } = engine();
    running.held = true;
    started("t", "own");
    await Promise.resolve();
    expect([running.count, running.stops]).toEqual([1, 1]);
    await completed("t", "own");
    expect(running.count).toBe(0);
  });

  it("ends the count of a turn that completes before its start returns", async () => {
    const { running, completed, turn } = engine();
    const quick = turn("t", "waits");
    await completed("t");
    running.go();
    await quick;
    expect(running.count).toBe(0);
  });

  it("counts a one-off call until it answers, and a voice call until it closes", async () => {
    const { instance, running, voice, voiceEvent } = engine();
    const text = instance.generateText!("a");
    expect(running.count).toBe(1);
    expect(await text).toBe("a");
    expect(running.count).toBe(0);
    await voice();
    expect(running.count).toBe(1);
    voiceEvent({ type: "closed", reason: null });
    expect(running.count).toBe(0);
    const session = await voice();
    await session.stop();
    expect([running.count, running.ended]).toEqual([0, 3]);
  });
});
