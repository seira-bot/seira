import type { EngineLiveVoiceStart, ProviderAdapter, ProviderInstance, TextGenerationOptions } from "../contracts.ts";

type TextCall = (prompt: string, options?: TextGenerationOptions) => Promise<string>;

/** Asks `enter` at the last moment before an engine does any work, and counts that work until it ends. A start that was
 * admitted earlier and waited (for memory, a sign-in, a tool) is refused here when this copy may no longer run. */
export function withStartGate(instance: ProviderInstance, enter: () => () => void): ProviderInstance {
  const adapter = instance.adapter;
  const turns = new Map<string, Set<() => void>>();
  const started = new WeakSet<() => void>();
  const during = async <T>(work: () => Promise<T>): Promise<T> => {
    const end = enter();
    try { return await work(); } finally { end(); }
  };
  adapter.onEvent((event) => {
    if (event.type !== "turn.completed") return;
    const ending = turns.get(event.threadId);
    turns.delete(event.threadId);
    // Listeners after this one may start follow-up work; it is counted before this turn's count ends.
    if (ending) queueMicrotask(() => { for (const end of ending) end(); });
  });
  const warm = adapter.cacheKeepWarm;
  const gated: ProviderAdapter = {
    ...adapter,
    // Hands back the engine's own promise: a turn can end right after it resolves, and even one extra step here would
    // let that end arrive before the caller has recorded the turn.
    sendTurn(input) {
      let end: () => void;
      try { end = enter(); } catch (error) { return Promise.reject(error); }
      const open = turns.get(input.threadId) ?? new Set();
      turns.set(input.threadId, open.add(end));
      const cancel = () => { open.delete(end); end(); };
      try {
        const sent = adapter.sendTurn(input);
        void sent.then(() => { started.add(end); }, cancel);
        return sent;
      } catch (error) {
        cancel();
        return Promise.reject(error);
      }
    },
    ...(warm ? {
      cacheKeepWarm: {
        ...warm,
        ping: (threadId, options) => during(() => warm.ping(threadId, options)),
        ...(warm.compact ? { compact: (threadId, options) => during(() => warm.compact!(threadId, options)) } : {}),
      },
    } : {}),
  };
  const open = instance as {
    adapter: ProviderAdapter;
    dispose: ProviderInstance["dispose"];
    generateText?: TextCall;
    generateMemoryText?: TextCall;
    reviewPermission?: ProviderInstance["reviewPermission"];
    startLiveVoice?: ProviderInstance["startLiveVoice"];
  };
  open.adapter = gated;
  const dispose = instance.dispose.bind(instance);
  // A driver may drop its listeners before a turn it cuts off reports its end. A turn that is still starting stays
  // counted, because a driver may launch its engine after it was disposed; so does every turn when disposing fails.
  open.dispose = async () => {
    await dispose();
    for (const [threadId, open] of turns) {
      for (const end of open) if (started.has(end)) { open.delete(end); end(); }
      if (!open.size) turns.delete(threadId);
    }
  };
  for (const name of ["generateText", "generateMemoryText"] as const) {
    const call = instance[name]?.bind(instance);
    if (call) open[name] = (prompt, options) => during(() => call(prompt, options));
  }
  const review = instance.reviewPermission?.bind(instance);
  if (review) open.reviewPermission = (prompt, signal) => during(() => review(prompt, signal));
  const voice = instance.startLiveVoice?.bind(instance);
  if (voice) open.startLiveVoice = async (input: EngineLiveVoiceStart) => {
    const end = enter();
    try {
      const session = await voice({ ...input, onEvent: (event) => {
        if (event.type === "closed" || event.type === "failed") end();
        input.onEvent(event);
      } });
      return { sdp: session.sdp, appendText: (text) => session.appendText(text), appendSpeech: (text) => session.appendSpeech(text), stop: () => session.stop().finally(end) };
    } catch (error) {
      end();
      throw error;
    }
  };
  return instance;
}
