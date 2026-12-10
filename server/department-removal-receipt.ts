import type { TeamSetupRequest } from "../shared/team-setup.ts";
import type { BotRecord } from "./store.ts";

/** The bots as they will be saved, with the reviewed removal's result receipt on the Chief that asked for it. */
export function withRemovalReceipt(bots: BotRecord[], request: TeamSetupRequest | undefined, name: string): BotRecord[] {
  if (!request) return bots;
  if (request.departmentDeletion?.name !== name || !bots.some((bot) => bot.id === request.botId)) throw new Error("The reviewed removal no longer has a valid owner");
  const lastTeamSetupReceipt = { requestId: request.requestId, result: { state: "applied" as const, bots: [], newTeams: [], removedTeam: name } };
  return bots.map((bot) => bot.id === request.botId ? { ...bot, lastTeamSetupReceipt } : bot);
}
