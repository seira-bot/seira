import { restoreAutomations, enabledAutomations } from "../clone-move/automations.ts";
import type { CloneMove } from "../clone-move/clone-move.ts";
import { createFinisher } from "../clone-move/finish.ts";
import { createServerWork } from "../clone-move/work.ts";
import type { HandoffView } from "../coordinator.ts";
import { earlierEnginesGone, engineProcesses, stopEarlierEngines } from "../engine-records.ts";
import type { ProviderRegistry } from "../harness/registry.ts";
import type { MoveAutomations } from "../move-freeze.ts";
import type { RoutineManager } from "../routines.ts";

export interface CloneHostDeps {
  move: CloneMove;
  registry: Pick<ProviderRegistry, "instances">;
  store: { readonly bots: ReadonlyArray<{ id: string }>; readonly groups: ReadonlyArray<{ id: string }> };
  /** A turn of this bot runs, starts or waits on the person. */
  botWorks(botId: string): boolean;
  stopBot(botId: string): Promise<unknown>;
  roomWorks(groupId: string): boolean;
  stopRoom(groupId: string): Promise<unknown>;
  automations: Omit<MoveAutomations, "routines"> & { routines(): RoutineManager | null };
  /** A pass over the schedules is under way. */
  ticking(): boolean;
  handoffs(): readonly HandoffView[];
  burst: { working(): boolean; open(): boolean };
  subagentGroups: { working(): boolean; open(): boolean; cut(): void };
  call: { open(): boolean; stop(): Promise<unknown> };
  signIns: { readonly active: boolean; clearInstance(instanceId: string): void };
  /** Bots' background work between its engine calls: memory upkeep, skill reviews. */
  upkeep(): boolean;
  /** A computer, a browser install or the engines themselves are being set up, changed or used without a turn. */
  machineWorks(): boolean;
  /** A backup or a restore is under way. */
  backingUp(): boolean;
  /** Closes helpers that stay open between turns: tool servers, browsers, a phone's screen. */
  closeHelpers(goOn: () => boolean): Promise<unknown>;
}

const HANDOFF_WAITS: ReadonlySet<HandoffView["status"]> = new Set(["source", "queued", "running", "resume"]);

/** What a clone asks of this server: whether it is busy, to stop everything, and to finish what a restart cut off. */
export function createCloneHost(deps: CloneHostDeps) {
  const { move, store } = deps;
  const runs = (status: string) => deps.automations.routines()!.listRuns().filter((run) => run.status === status);
  const closeEngines = () => Promise.all(deps.registry.instances().map((instance) => instance.adapter.stopAll()));
  const work = createServerWork({ kinds: [
    { name: "turns", running: () => store.bots.some((bot) => deps.botWorks(bot.id)), stop: () => Promise.all(store.bots.map((bot) => deps.stopBot(bot.id))) },
    { name: "rooms", running: () => store.groups.some((group) => deps.roomWorks(group.id)), stop: () => Promise.all(store.groups.map((group) => deps.stopRoom(group.id))) },
    {
      name: "routines and workflows",
      running: () => deps.automations.routines()!.schedulerState().unreadable || runs("running").length > 0 || deps.ticking(),
      waiting: () => runs("queued").length > 0,
      stop: () => Promise.all(runs("running").map((run) => deps.automations.routines()!.cancelRun(run.id))),
    },
    { name: "hand-offs", running: () => false, waiting: () => deps.handoffs().some((node) => HANDOFF_WAITS.has(node.status)) },
    { name: "bursts", running: deps.burst.working, waiting: deps.burst.open },
    { name: "subagent groups", running: deps.subagentGroups.working, waiting: deps.subagentGroups.open, stop: deps.subagentGroups.cut },
    { name: "calls", running: deps.call.open, stop: deps.call.stop },
    { name: "sign-ins", running: () => deps.signIns.active, stop: () => { for (const { instanceId } of deps.registry.instances()) deps.signIns.clearInstance(instanceId); } },
    { name: "upkeep", running: deps.upkeep },
    { name: "a backup or a restore", running: deps.backingUp },
    { name: "computers", running: deps.machineWorks },
    { name: "engine work", running: () => move.working() !== 0 },
    { name: "engine processes", running: () => engineProcesses() !== 0, stop: (goOn) => Promise.all([closeEngines(), deps.closeHelpers(goOn)]), rests: true },
    { name: "engines from before the restart", running: () => !earlierEnginesGone(), stop: stopEarlierEngines, rests: true },
  ] });
  const finish = createFinisher({ move, drain: work.drain, restore: (saved) => restoreAutomations(deps.automations, saved) });
  // An open session can begin a turn by itself, so none stays open on a server that may not work.
  move.whileFree(() => {}, () => { void closeEngines().catch((error: unknown) => console.warn(`clone move: could not close the engines' sessions (${(error as Error).message})`)); });

  return { move, busy: work.busy, waitsFor: work.waitsFor, rest: work.rest, drain: work.drain, automations: () => enabledAutomations(deps.automations), finish };
}

export type CloneHost = ReturnType<typeof createCloneHost>;
