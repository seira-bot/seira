/** The morning brief as a short deck of decisions, and the person's learned rhythm. Both belong to the owner of a
 * personal install or Cloud: a Team Cloud or a hosted workspace answers 404, and a client hides the feature then. */

/** GET /api/briefing: today's brief as a deck. The summary lines and the cards come from the brief the server already
 * keeps; nothing here starts an AI turn. */
export interface BriefingView {
  /** The person's local date the deck is for, "YYYY-MM-DD". */
  day: string;
  /** At most five short lines, built with no AI, on what the day holds. */
  summary: string[];
  /** At most five cards, most urgent first. Empty when nothing needs the person. */
  cards: BriefingCard[];
  /** Where the brief lives: the chat a client opens for the whole brief. */
  home?: { botId: string; threadId: string };
  /** The next time the brief is posted and pushed, epoch ms, from the person's rhythm or 8:00 in their zone; absent when
   * there is no brief (the default routine is paused or deleted, or nothing is connected). A phone schedules its own
   * local notification for it. */
  morningAt?: number;
  /** How many more days of use the rhythm needs before it times the brief and tells bots; 0 once it does. */
  rhythmDaysLeft: number;
}

/** "email": an important email or one waiting on a reply; "meeting": a meeting today that needs something (a clash,
 * prep); "routine": a routine that failed or missed; "trouble": an app Seira can't read, an AI that is signed out, a
 * usage limit; "question": a bot waiting on the person's answer; "suggestion": something often missed, offered as a
 * routine or a change. */
export type BriefingCardKind = "email" | "meeting" | "routine" | "trouble" | "question" | "suggestion";

/** What swiping right or pressing the card's main button does.
 * "act": runs `accept` at once; it never sends, pays or deletes, so it needs no confirmation (a reply draft, a routine
 * offered in chat). "open": opens `open`, where the person answers; a swipe never answers a question
 * or an approval. */
export type BriefingSwipe = "act" | "open";

export interface BriefingCard {
  /** Stable for the day; the id an action names. */
  id: string;
  kind: BriefingCardKind;
  /** One line, plain text. Untrusted when it comes from mail or an invite: render as text, never as markup. */
  title: string;
  /** One or two lines, plain text, same rule. */
  text: string;
  /** Why it is here, in a few words: "Waiting on your reply for 2 days", "You usually ask this around 9:00". */
  why?: string;
  /** The app it comes from, for its logo: "gmail", "googlecalendar", "seira". */
  source?: string;
  /** When the thing happened or happens, epoch ms. */
  at?: number;
  swipe: BriefingSwipe;
  /** The main action's label in the app's language, "Draft a reply". Absent when `swipe` is "open". */
  accept?: string;
  /** Where Open goes: a chat, or an https page such as the email in Gmail. */
  open?: { botId: string; threadId: string } | { url: string };
  /** Skip asks the server never to offer this again (a suggestion); otherwise Skip only clears it for today. */
  skipForgets?: true;
}

/** POST /api/briefing/cards/:id. "accept" runs the card's main action (only when `swipe` is "act"); "skip" clears it
 * for today, or for good when `skipForgets`; "later" moves it to the next brief; "undo" puts back the last skip or later
 * of this card within 30 seconds. */
export type BriefingAction = "accept" | "skip" | "later" | "undo";

export interface BriefingActionAnswer {
  ok: boolean;
  /** Where the person should look next, for an accept that started work in a chat. */
  open?: { botId: string; threadId: string };
  /** The deck after the action. */
  view?: BriefingView;
}

/** A presence ping's optional state, sent with POST /api/presence/active. Absent means "active" (an app that predates
 * it). "away": the window was hidden, the screen locked, the computer slept, or the phone app went to the background.
 * "typing": the person typed in a composer since the last ping. Older servers ignore the field. */
export type PresenceState = "active" | "away" | "typing";

/** GET /api/rhythm: what Seira learned of when the person is around, from when they use Seira. Times only, never what
 * they wrote. Minutes are local minutes after midnight, in `timeZone`. DELETE /api/rhythm forgets it at once, and
 * PUT /api/rhythm with { learning: boolean } turns learning off or on. POST /api/rhythm/restore puts it back for 30 seconds after that, else it answers 409, or 500 when what was put back could not be saved.
 * Forgetting erases what Seira keeps; it does not reach what bots or their AI service already received. */
export interface RhythmView {
  timeZone?: string;
  /** Days with enough use to count, of the last 14. */
  daysCounted: number;
  /** Days still needed before the rhythm times the brief and tells bots; 0 once it does. */
  daysLeft: number;
  /** Median first and last active minute, weekdays and weekends apart when each has enough days. */
  firstActive?: RhythmTime;
  lastActive?: RhythmTime;
  /** The hours they reply to Seira's messages fastest, local hours 0–23. */
  quickHours?: number[];
  /** The hours they send the most, local hours 0–23. */
  busyHours?: number[];
  /** The hours meetings usually fill, local hours 0–23. */
  meetingHours?: number[];
  /** Weekday (0 = Sunday) × hour: the share of counted days active then, 0–1, rounded to two places. */
  heatmap: number[][];
  /** Today so far, in 15-minute slots from 4:00 local: "a" active, "t" typing, "m" meeting, "-" nothing. 96 characters. */
  today: string;
  /** The brief's next time and why: "rhythm" (15 minutes before they usually arrive) or "default" (8:00). */
  morning?: { at: number; basis: "rhythm" | "default" };
  /** The owner turned learning off: Seira records nothing new and uses none of what it kept. */
  paused?: true;
  /** Learning is off now, but the off choice is not saved yet: Seira saves it again on the next request or within the hour. A restart before then turns learning on again. */
  pausedUnsaved?: true;
}

export interface RhythmTime {
  weekday?: number;
  weekend?: number;
  /** The days each median is taken from. */
  weekdayDays: number;
  weekendDays: number;
}
