// Security invariant: on a Team Cloud the bot box is what keeps one member's conversations from another member's bot
// shell (docs/team-cloud.md, "In the bot box"). When the machine refuses the box, every turn runs confined, never with
// an open shell. An operator's SEIRA_BOT_BOX=0 is a choice the Admin shows, so it keeps turns as they were.

/** Whether a Team Cloud's turns must run confined because the bot box should be on for every bot but is not. */
export function teamTurnsUnboxed(team: unknown, box: { enabled(): boolean; switchedOff(): boolean }): boolean {
  return team !== null && team !== undefined && !box.enabled() && !box.switchedOff();
}
