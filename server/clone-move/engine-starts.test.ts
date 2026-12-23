import { describe, expect, it } from "vitest";

import type { EngineLiveVoiceEvent, EngineLiveVoiceStart, ProviderInstance, RuntimeEvent } from "../contracts.ts";
import { withStartGate } from "./engine-starts.ts";

function engine() {
  const ran: string[] = [];
  const listeners = new Set<(event: RuntimeEvent) => void>();
  const running = { count: 0, held: false, stuck: false, ended: 0, go: () => {}, closing: Promise.resolve() };
  let voiceEvent: (event: EngineLiveVoiceEvent) => void = () => {};
  const instance = withStartGate({
    adapter: {
      sendTurn: async ({ text }: { text: string }) => { if (text === "fails") throw new Error("no engine"); if (text === "waits") await new Promise<void>((go) => { running.go = go; }); ran.push(`turn ${text}`); return { turnId: "u" }; },
      onEvent: (listener: (event: RuntimeEvent) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
      cacheKeepWarm: { ping: async () => { ran.push("ping"); return { ok: false, reason: "x" }; }, hold: () => true, compact: async () => { ran.push("compact"); return { ok: false, reason: "x" }; } },
    },
    dispose: async () => { if (running.stuck) throw new Error("still open"); await running.closing; listeners.clear(); },
    generateText: async (prompt: string) => { ran.push(`text ${prompt}`); return prompt; },
    generateMemoryText: async (prompt: string) => { ran.push(`memory ${prompt}`); return prompt; },
    reviewPermission: async () => { ran.push("review"); return "ok"; },
    startLiveVoice: async (input: EngineLiveVoiceStart) => { voiceEvent = input.onEvent; ran.push("voice"); return { sdp: "answer", appendText() {}, appendSpeech() {}, stop: async () => {} }; },
  } as unknown as ProviderInstance, () => {
    if (running.held) throw new Error("held");
    running.count += 1;
    let open = true;
    return () => { if (open) { open = false; running.count -= 1; running.ended += 1; } };
  });
  const completed = async (threadId: string, turnId = "u") => {
    for (const listener of listeners) listener({ type: "turn.completed", threadId, turnId, ok: true } as RuntimeEvent);
    await Promise.resolve();
  };
  const turn = (threadId: string, text = "hi") => instance.adapter.sendTurn({ threadId, text } as never);
  const voice = () => instance.startLiveVoice!({ onEvent() {} } as unknown as EngineLiveVoiceStart);
  return { instance, ran, running, completed, turn, voice, voiceEvent: (event: EngineLiveVoiceEvent) => voiceEvent(event) };
}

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
    const { adapter } = withStartGate({ adapter: { sendTurn: () => sent, onEvent: () => () => {} }, dispose: async () => {} } as unknown as ProviderInstance, () => () => {});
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
    const { instance, running, turn } = engine();
    await turn("t1");
    const starting = turn("t2", "waits");
    await instance.dispose();
    expect(running.count).toBe(1);
    running.go();
    await starting;
    expect(running.count, "its engine may run now, and nothing reports its end").toBe(1);
  });

  it("keeps counting a turn that starts while its engine is still closing", async () => {
    const { instance, running, turn } = engine();
    await turn("t1");
    const starting = turn("t2", "waits");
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
    await turn("t");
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
