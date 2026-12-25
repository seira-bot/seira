// How far a guest link trusts its peer, and what it says about each crossing.
/** Why work from a peer was refused. `bot`: the bot is not there or not exposed. `unavailable`: it takes no work now.
 * `root`: work that this link did not start uses its id. `limit`: the policy did not admit it. */
export type LinkRefusal = "bot" | "unavailable" | "root" | "limit" | "files" | "error";
/** One crossing of a guest link, for the activity record: who, and which hand-off, never its words. `bot` is the bot of
 * this server, `far` the peer's. `sent` comes once for one `id`, although a restart sends the hand-off again. */
export type LinkEvent = { peer: string; bot: string; far: string; farName?: string; id: string } & ({ kind: "sent" | "received" } | { kind: "refused"; reason: LinkRefusal }
  | { kind: "result-sent" | "result-received"; ok: boolean; outcome?: string });

/** How far a guest link trusts its peer. */
export interface LinkPolicy {
  /** The peer's key, set by this server: the peer cannot choose the address its bots get here. */
  key: string;
  /** The peer can see this bot and hand it work. Asked again at every hand-off. */
  exposed(botId: string): boolean;
  /** Why one more hand-off from the peer is refused now, with `open` of its hand-offs at work here. Null admits it. */
  admit(peer: string, open: number): string | null;
  /** What the peer is told when work fails here, in place of the local text. */
  failText(text: string): string;
  /** `handedTo`: the hand-off tool's answer. `otherSide`: the peer, in the texts that name it. */
  words: { handedTo: string; otherSide: string };
  /** A hand-off that the peer has not taken this long after it was made fails here, and does not go out after that. */
  unsentMs?: number;
  record?(event: LinkEvent): void;
}
