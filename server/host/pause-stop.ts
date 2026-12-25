// Stops what paused bots are doing. One failure never keeps the rest running: every bot, conversation and room is tried.

import { TURN_NOT_ENDED, type ProviderAdapter } from "../contracts.ts";

export interface PauseStopDeps {
  /** Ends the helper groups this bot started. */
  stopGroups(botId: string): void;
  threads(botId: string): readonly string[];
  working(botId: string, threadId: string): boolean;
  /** Rejects when the work in this conversation may still run. */
  stopThread(botId: string, threadId: string): Promise<void>;
  /** Tries again to end engine processes that outlived this bot's turns. Rejects when one may still run. */
  stopLeftovers(botId: string): Promise<void>;
  /** The rooms where it is this bot's turn now. */
  rooms(botId: string): readonly string[];
  /** Rejects when the bot's turn in this room may still run. */
  stopRoom(roomId: string, botId: string): Promise<void>;
  log(botId: string, error: unknown): void;
}

export interface PauseStopResult {
  /** How many conversations stopped. */
  stopped: number;
  /** How many bots may still be working. */
  mayStillRun: number;
}

export function createPauseStop(deps: PauseStopDeps) {
  return async (botIds: readonly string[]): Promise<PauseStopResult> => {
    let stopped = 0;
    const failed = new Set<string>();
    const attemptFor = (botId: string) => async (step: () => void | Promise<void>) => {
      try {
        await step();
      } catch (error) {
        failed.add(botId);
        deps.log(botId, error);
      }
    };
    for (const botId of botIds) {
      const attempt = attemptFor(botId);
      await attempt(() => deps.stopGroups(botId));
      await attempt(async () => {
        for (const threadId of deps.threads(botId)) {
          if (!deps.working(botId, threadId)) continue;
          await attempt(async () => { await deps.stopThread(botId, threadId); stopped++; });
        }
      });
      await attempt(async () => {
        for (const roomId of deps.rooms(botId)) await attempt(async () => { await deps.stopRoom(roomId, botId); stopped++; });
      });
    }
    // Each can take seconds, so together: the app waits a minute for the answer.
    await Promise.all(botIds.map((botId) => attemptFor(botId)(() => deps.stopLeftovers(botId))));
    return { stopped, mayStillRun: failed.size };
  };
}

/** `stopLeftovers` over every engine there is: the bot may have changed engines since the turn that left a process. */
export const leftoversOf = (engines: () => readonly { adapter: Pick<ProviderAdapter, "stopLeftovers"> }[]): PauseStopDeps["stopLeftovers"] => async (botId) => {
  const ended = await Promise.all(engines().map(({ adapter }) => adapter.stopLeftovers?.(botId)));
  if (ended.includes(false)) throw new Error(TURN_NOT_ENDED);
};
