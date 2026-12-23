import type { CloneDrain, CloneMove } from "./clone-move.ts";

const RETRY_MS = 5_000;
const RETRY_MAX_MS = 60_000;

/** Finishes a revocation or a resume that was cut off, and tries again until it is done. The record holds the server
 * until then, so nothing starts before. Calls while one is at work share it. */
export function createFinisher({ move, drain, restore, retryMs = RETRY_MS, log = console.warn }: {
  move: Pick<CloneMove, "unfinished" | "source" | "target">;
  drain: CloneDrain;
  /** Leaves on exactly the automations with these keys. */
  restore(automations: readonly string[]): Promise<void>;
  retryMs?: number;
  log?: (line: string) => void;
}): () => Promise<void> {
  const step = async (): Promise<boolean> => {
    const left = move.unfinished();
    if (!left) return false;
    if (left.step === "revoking") {
      await move.target.finishRevoking(left.operation, drain);
    } else {
      await restore(left.automations);
      move.source.resumed(left.operation);
    }
    return true;
  };
  let working: Promise<void> | null = null;
  const finish = async () => {
    for (let wait = retryMs; ; wait = Math.min(wait * 2, RETRY_MAX_MS)) {
      try {
        if (!(await step())) return;
      } catch (error) {
        log(`clone move: could not finish it yet (${error instanceof Error ? error.message : String(error)}); it tries again`);
        await new Promise<void>((resolve) => { setTimeout(resolve, wait).unref(); });
      }
    }
  };
  return () => working ??= finish().finally(() => { working = null; });
}
