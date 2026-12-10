export const TICK_MS = 2_000;
/** No turn began this long after the message: no bot will write a summary. */
export const NO_ANSWER_MS = 20_000;
/** A turn still running this long after the message: the report goes without waiting for its summary. */
export const LONGEST_WAIT_MS = 10 * 60_000;
export const RETRY_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000] as const;
export const KEPT_MS = 7 * 24 * 3_600_000;
/** A line older than this is history arriving (a restore, a move), not a person writing now. */
export const FRESH_MS = 10 * 60_000;
export const REPEAT_MS = 30 * 60_000;
export const ALREADY_PREPARED = "Already prepared: report_bug writes one draft per message. Do not call it again for it.";
export const NO_DRAFT = "No draft: report_bug writes a bug report for a message a person wrote, and no person wrote the message you are answering.";

/** The first question about open reports after a start (an update starts the server, and is when a fix arrives), then how often. */
export const STATUS_FIRST_MS = 60_000;
export const STATUS_EVERY_MS = 60 * 60_000;
/** A report is asked about this long at most, then left with the status it last had. */
export const TRACKED_MS = 90 * 24 * 3_600_000;
/** After its fix line went, a report is kept this long for the note on the bot's next turn there. */
export const TOLD_KEPT_MS = 7 * 24 * 3_600_000;
/** A draft nobody sent is let go after this, and its line goes with it. */
export const OFFER_KEPT_MS = 7 * 24 * 3_600_000;
/** A draft that went is kept this long: its line, and "an open report about the same error". */
export const SENT_KEPT_MS = 30 * 24 * 3_600_000;
/** One person's drafts: more push out only their own oldest, never another person's. */
export const MAX_DRAFTS_EACH = 20;
/** The reaction key of the person who runs this app. Only their drafts carry the server's own log, which they can read anyway. */
export const OWNER = "user";
/** The same error is offered to the same person at most once in this time. */
export const OFFER_EVERY_MS = 24 * 3_600_000;
/** A question of the Seira team is offered to the person's @devs message this long after the chat told them of it. */
export const QUESTION_OPEN_MS = 7 * 24 * 3_600_000;
