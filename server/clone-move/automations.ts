import { type MoveAutomations, switchAutomationsOff } from "../move-freeze.ts";

interface Automation { key: string; on: boolean; switchOn?: () => unknown }

/** Throws when one of the lists can't be told. */
function every(from: MoveAutomations): Automation[] {
  const [routines, calls, webhooks, appEvents, waits] = [from.routines(), from.calls(), from.webhooks(), from.appEvents(), from.waits()];
  if (!routines || !calls || !webhooks || !appEvents || !waits) throw new Error("the automations are not read yet");
  return [
    ...routines.listRoutines().map(({ id, enabled }) => ({ key: `routine:${id}`, on: enabled, switchOn: () => routines.update(id, { enabled: true }) })),
    ...calls.list().map(({ id, nextRunAt }) => ({ key: `call:${id}`, on: nextRunAt !== null })),
    ...webhooks.list().map(({ id, enabled }) => ({ key: `webhook:${id}`, on: enabled, switchOn: () => webhooks.update(id, { enabled: true }) })),
    ...appEvents.list().map(({ id, enabled }) => ({ key: `app-event:${id}`, on: enabled, switchOn: () => appEvents.update(id, { enabled: true }) })),
    ...waits.all().map(({ id }) => ({ key: `wait:${id}`, on: true })),
  ];
}

/** The keys of every automation that is on, as a freeze saves them. */
export const enabledAutomations = (from: MoveAutomations): string[] => every(from).filter(({ on }) => on).map(({ key }) => key);

/** Leaves on only what `saved` names. It throws while another one is still on. One of `saved` that can't be switched on
 * is logged: this server may work without it, and its owner can switch it on. */
export async function restoreAutomations(from: MoveAutomations, saved: readonly string[], log: (line: string) => void = console.warn): Promise<void> {
  const keep = new Set(saved);
  const extra = () => enabledAutomations(from).filter((key) => !keep.has(key));
  const off = extra();
  if (off.length) await switchAutomationsOff(from, new Set(off));
  if (extra().length) throw new Error("an automation that was off is still on");
  const known = new Map(every(from).map((automation) => [automation.key, automation]));
  for (const key of keep) {
    const automation = known.get(key);
    if (automation?.on) continue;
    try {
      if (!automation?.switchOn) throw new Error(automation ? "save it again to switch it on" : "it is gone");
      await automation.switchOn();
    } catch (error) {
      log(`clone move: could not switch ${key} back on (${error instanceof Error ? error.message : String(error)})`);
    }
  }
}
