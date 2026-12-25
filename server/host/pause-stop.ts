// Stops what paused bots are doing. One failure never keeps the rest running: every bot, conversation and room is tried.

export interface PauseStopDeps {
  /** Ends the helper groups this bot started. */
  stopGroups(botId: string): void;
  threads(botId: string): readonly string[];
  working(botId: string, threadId: string): boolean;
  /** Rejects when the work in this conversation may still run. */
  stopThread(botId: string, threadId: string): Promise<void>;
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
    let stopped = 0, mayStillRun = 0;
    for (const botId of botIds) {
      let failed = false;
      const attempt = async (step: () => void | Promise<void>) => {
        try {
          await step();
        } catch (error) {
          failed = true;
          deps.log(botId, error);
        }
      };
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
      if (failed) mayStillRun++;
    }
    return { stopped, mayStillRun };
  };
}
