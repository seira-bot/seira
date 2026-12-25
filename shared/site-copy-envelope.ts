// What the owner's computer seals when it copies sign-ins to a bot browser on their own server, and what the server binds
// the seal to. Both sides build the bound data with siteCopyAAD, each from its own record of the transfer.

/** HPKE info string of this one use, so nothing sealed for another use opens here. */
export const SITE_COPY_INFO = "Seira site copy v1";

/** The most sealed text: every byte the receiver's rules allow, twice for JSON escapes, and the JSON around 1,500 cookies. */
export const SITE_COPY_MAX_BYTES = 2_621_440;

export type SiteCopyTarget = { profile: string } | { bot: string };

export interface SiteCopyBinding {
  ticket: string;
  /** The public id of the signed-in session that asked for the ticket. */
  session: string;
  target: SiteCopyTarget;
  /** The server's address as the sender reached it, such as `https://seira.example.com`. */
  origin: string;
  sites: readonly string[];
}

/** What the consent screen named: every bot that uses the browser, and whether all bots run in the bot box. */
export interface SiteCopySeen { bots: readonly string[]; boxed: boolean }

/** What is not as the person saw it any more. */
export type SiteCopyChange = "server" | "bot" | "bots" | "box";

/** The `code` of an answer that means: nothing was written, and this ticket never will be. */
export type SiteCopyCode = "copy_changed" | "copy_expired" | "copy_not_received";

export const siteCopyTargetName = (target: SiteCopyTarget): string => ("bot" in target ? `bot:${target.bot}` : `profile:${target.profile}`);

/** The order and repeats of the sites do not matter. */
export function siteCopyAAD({ ticket, session, target, origin, sites }: SiteCopyBinding): Uint8Array {
  return new TextEncoder().encode(JSON.stringify([SITE_COPY_INFO, ticket, session, siteCopyTargetName(target), origin, [...new Set(sites)].sort()]));
}
