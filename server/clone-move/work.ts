import type { CloneDrain } from "./clone-move.ts";

/** One kind of work this server does. Both questions are answered at once; a throw counts as yes. */
export interface WorkKind {
  name: string;
  /** False only when it is known that none of it runs or is starting. */
  running(): boolean;
  /** Work that is accepted and hasn't started. A freeze waits for it; a drain leaves it, because nothing starts it any more. */
  waiting?(): boolean;
  /** Stops what runs. It may be called again while it is still at work. `goOn` turns false once work begins that this stop
   * must not cut off: a stop that takes a while asks again before it closes what such work could use. */
  stop?(goOn: () => boolean): unknown;
  /** The longest one `stop` is waited for. */
  limitMs?: number;
  /** Its `stop` cuts no work off: it closes what stays open between two pieces of work. */
  rests?: true;
}

export const STOP_MAX_MS = 10_000;
export const SETTLE_MAX_MS = 45_000;
const LOOK_MS = 100;
const STOP_AGAIN_MS = 2_000;

export type ServerWork = ReturnType<typeof createServerWork>;

export function createServerWork({ kinds, settleMs = SETTLE_MAX_MS, log = console.warn }: { kinds: readonly WorkKind[]; settleMs?: number; log?: (line: string) => void }) {
  const mayBe = (ask: () => boolean) => { try { return ask() !== false; } catch { return true; } };
  const running = (of = kinds) => of.filter((kind) => mayBe(kind.running));
  const underWay = (of = kinds) => of.filter((kind) => mayBe(kind.running) || (kind.waiting !== undefined && mayBe(kind.waiting)));
  const look = () => new Promise<void>((resolve) => { setTimeout(resolve, LOOK_MS); });

  const stopKind = async ({ name, stop, limitMs = STOP_MAX_MS }: WorkKind, goOn: () => boolean): Promise<void> => {
    if (!stop) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(() => { log(`clone move: stopping ${name} takes longer than ${limitMs} ms`); resolve(); }, limitMs);
    });
    const stopped = Promise.resolve().then(() => stop(goOn)).then(() => {}, (error: unknown) => { log(`clone move: could not stop ${name} (${error instanceof Error ? error.message : String(error)})`); });
    await Promise.race([stopped, late]).finally(() => clearTimeout(timer));
  };
  const stopAll = (of: readonly WorkKind[], goOn: () => boolean) => Promise.all(of.map((kind) => stopKind(kind, goOn)));

  /** Stops `of` until `left` finds nothing, the time is over or `goOn` says no. A start that was on its way can come up
   * after the first stop. */
  async function settle(of: readonly WorkKind[], left: () => WorkKind[], goOn: () => boolean = () => true): Promise<WorkKind[]> {
    const until = Date.now() + settleMs;
    await stopAll(of, goOn);
    let stoppedAt = Date.now();
    for (let still = left(); ; still = left()) {
      if (!still.length || Date.now() >= until || !goOn()) return still;
      if (Date.now() - stoppedAt < STOP_AGAIN_MS) { await look(); continue; }
      await stopAll(still, goOn);
      stoppedAt = Date.now();
    }
  }

  return {
    /** Whether anything runs or waits to start, for a freeze or a stage: it answers at once, and yes when it can't tell. */
    busy: () => underWay().length > 0,
    /** The names of what `busy` waits for. */
    waitsFor: () => underWay().map((kind) => kind.name),
    /** Closes what stays open between two pieces of work (an idle engine session), so that `busy` can answer no. False
     * while there is work, or once some begins: no further stop starts after that. */
    async rest(): Promise<boolean> {
      const others = kinds.filter((kind) => !kind.rests), free = () => underWay(others).length === 0;
      return free() && (await settle(kinds.filter((kind) => kind.rests), () => underWay(), free)).length === 0;
    },
    drain: {
      async stop() {
        const still = await settle(kinds.filter((kind) => kind.rests || mayBe(kind.running)), () => running());
        if (still.length) log(`clone move: still running: ${still.map((kind) => kind.name).join(", ")}`);
      },
      idle: () => running().length === 0,
    } satisfies CloneDrain,
  };
}
