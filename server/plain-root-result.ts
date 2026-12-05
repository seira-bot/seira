import type { HostTurnResult } from "./coordinator.ts";

/**
 * The result a settler-owned root ends with. The settler's caller already got the full outcome, cap and cards included,
 * and owns what comes next. A cap here would end the root as "continue", and the runtime would then run the step again.
 */
export function plainRootResult(result: HostTurnResult): HostTurnResult {
  const { cap: _cap, cards: _cards, ...plain } = result;
  return plain;
}
