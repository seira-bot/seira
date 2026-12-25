// Whether a routine's target can take a run now, and whether it is still there at all.
import type { RoutineRun } from "./routines.ts";

type Target = Pick<RoutineRun, "target" | "groupId" | "botId">;
type TargetState = "ready" | "busy" | "missing";

export interface RoutineTargetOptions {
  botState: (botId: string) => TargetState;
  /** `botState(botId) === "missing"` without the work of finding a free slot: the scheduler asks this for every enabled routine. */
  botMissing?: (botId: string) => boolean;
  /** Without a group, the goal runs in the bot's own conversation and its state is the bot's. */
  goalState?: (groupId: string | undefined, coordinatorBotId: string) => TargetState;
}

export function targetState(options: RoutineTargetOptions, target: Target): TargetState {
  if (target.target === "room-goal") return options.goalState?.(target.groupId, target.botId) ?? "missing";
  return options.botState(target.botId);
}

export function targetMissing(options: RoutineTargetOptions, target: Target): boolean {
  const botsOwn = target.target !== "room-goal" || (options.goalState !== undefined && !target.groupId);
  return botsOwn && options.botMissing ? options.botMissing(target.botId) : targetState(options, target) === "missing";
}
