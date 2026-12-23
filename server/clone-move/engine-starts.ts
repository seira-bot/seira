import { type EngineLiveVoiceStart, type ProviderAdapter, type ProviderInstance, type TextGenerationOptions, TurnNotStartedError } from "../contracts.ts";

type TextCall = (prompt: string, options?: TextGenerationOptions) => Promise<string>;

/** How often a turn that a disposed engine still started is looked at until its engine is gone. */
const LATE_LOOK_MS = 1_000;

export interface StartGate {
  /** Counts work from its start; throws when it may not start. The returned call ends it. */
  enter(): () => void;
  /** Counts work that an engine began without asking. */
  already(): () => void;
  /** True while this copy may run no work. */
  held(): boolean;
}
export const OPEN_GATE: StartGate = { enter: () => () => {}, already: () => () => {}, held: () => false };

/** Asks the gate at the last moment before an engine does any work, and counts that work until it ends. A start that was
 * admitted earlier and waited (for memory, a sign-in, a tool) is refused here when this copy may no longer run. A turn
 * that an open engine session starts by itself is counted too, and stopped while this copy may not run. */
export function withStartGate(instance: ProviderInstance, gate: StartGate): ProviderInstance {
  const adapter = instance.adapter;
  /** `began`: the engine's start returned. `endedEarly`, `startedEarly`: turns seen on the thread while it had not. */
  type Turn = { end: () => void; id?: string; began: boolean; endedEarly: Set<string | undefined>; startedEarly: Set<string> };
  const turns = new Map<string, Set<Turn>>();
  let disposal: Promise<void> | null = null;
  const track = (threadId: string, end: () => void, id?: string): Turn => {
    const turn: Turn = { end, began: id !== undefined, endedEarly: new Set(), startedEarly: new Set(), ...(id === undefined ? {} : { id }) };
    turns.set(threadId, (turns.get(threadId) ?? new Set()).add(turn));
    return turn;
  };
  const drop = (threadId: string, turn: Turn) => {
    const open = turns.get(threadId);
    if (open?.delete(turn) && !open.size) turns.delete(threadId);
    turn.end();
  };
  const during = async <T>(work: () => Promise<T>): Promise<T> => {
    const end = gate.enter();
    try { return await work(); } finally { end(); }
  };
  const startedByItself = (threadId: string, id: string) => {
    const turn = track(threadId, gate.already(), id);
    if (disposal) void endLate(threadId, turn);
    if (gate.held()) void Promise.resolve().then(() => adapter.stopAll()).catch((error: unknown) => console.warn(`clone move: could not stop an engine's own turn (${(error as Error).message})`));
  };
  const sawStart = (threadId: string, id: string) => {
    const open = [...turns.get(threadId) ?? []];
    if (open.some((turn) => turn.id === id)) return;
    const starting = open.filter((turn) => !turn.began);
    // Which start this belongs to is known once that start returns its id.
    if (starting.length) for (const turn of starting) turn.startedEarly.add(id);
    else startedByItself(threadId, id);
  };
  adapter.onEvent((event) => {
    if (event.type === "turn.started" && event.turnId !== undefined) sawStart(event.threadId, event.turnId);
    if (event.type !== "turn.completed") return;
    const ending: Turn[] = [];
    for (const turn of turns.get(event.threadId) ?? []) {
      if (!turn.began) turn.endedEarly.add(event.turnId);
      else if (event.turnId === undefined || turn.id === event.turnId) ending.push(turn);
    }
    // Listeners after this one may start follow-up work; it is counted before this turn's count ends.
    if (ending.length) queueMicrotask(() => { for (const turn of ending) drop(event.threadId, turn); });
  });
  /** A disposed driver reports no end, so its late engine is stopped again and looked at until it is gone. */
  const endLate = async (threadId: string, turn: Turn) => {
    for (;;) {
      await disposal?.catch(() => {});
      if (!disposal || !turns.get(threadId)?.has(turn)) return;
      try {
        await dispose();
        if (!adapter.hasSession(threadId)) return drop(threadId, turn);
      } catch (error) {
        console.warn(`clone move: a late engine did not stop (${(error as Error).message})`);
      }
      await new Promise<void>((resolve) => { setTimeout(resolve, LATE_LOOK_MS).unref(); });
    }
  };
  const began = (threadId: string, turn: Turn, id: string) => {
    turn.began = true;
    turn.id = id;
    for (const other of turn.startedEarly) if (other !== id && !turn.endedEarly.has(other)) sawStart(threadId, other);
    if (turn.endedEarly.has(id)) drop(threadId, turn);
    else if (disposal) void endLate(threadId, turn);
  };
  const warm = adapter.cacheKeepWarm;
  const gated: ProviderAdapter = {
    ...adapter,
    // Hands back the engine's own promise: a turn can end right after it resolves, and even one extra step here would
    // let that end arrive before the caller has recorded the turn.
    sendTurn(input) {
      let end: () => void;
      try { end = gate.enter(); } catch (error) { return Promise.reject(error); }
      const turn = track(input.threadId, end);
      // Which of the turns seen meanwhile were this start's own is not known, so each without an end stays counted.
      const cancel = (error: unknown) => {
        // A refusal names the turn it ended, and no event says so.
        if (error instanceof TurnNotStartedError) for (const open of turns.get(input.threadId) ?? []) if (!open.began) open.endedEarly.add(error.turnId);
        drop(input.threadId, turn);
        for (const id of turn.startedEarly) if (!turn.endedEarly.has(id)) sawStart(input.threadId, id);
      };
      try {
        const sent = adapter.sendTurn(input);
        void sent.then(({ turnId }) => began(input.threadId, turn, turnId), cancel);
        return sent;
      } catch (error) {
        cancel(error);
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
  // A driver may drop its listeners before a turn it cuts off reports its end. A turn whose start had not returned when
  // disposing began is not among them, because a driver may launch its engine after that; nor is any when disposing fails.
  open.dispose = async () => {
    const cut = [...turns].flatMap(([threadId, open]) => [...open].filter((turn) => turn.began).map((turn) => ({ threadId, turn })));
    const closing = dispose();
    disposal = closing;
    try {
      await closing;
    } catch (error) {
      if (disposal === closing) disposal = null;
      throw error;
    }
    for (const { threadId, turn } of cut) drop(threadId, turn);
  };
  for (const name of ["generateText", "generateMemoryText"] as const) {
    const call = instance[name]?.bind(instance);
    if (call) open[name] = (prompt, options) => during(() => call(prompt, options));
  }
  const review = instance.reviewPermission?.bind(instance);
  if (review) open.reviewPermission = (prompt, signal) => during(() => review(prompt, signal));
  const voice = instance.startLiveVoice?.bind(instance);
  if (voice) open.startLiveVoice = async (input: EngineLiveVoiceStart) => {
    const end = gate.enter();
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
