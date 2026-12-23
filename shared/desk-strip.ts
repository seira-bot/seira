/** What the page on screen tells the desktop app for the strip of pinned bots above other apps: who is in it and the mark
 * each one carries. Security: it never holds a message, a command or an answer, because it shows over other apps. The
 * strip's own words come from the desktop app. */
export interface DeskStripBot {
  botId: string;
  /** The conversation a click opens. */
  threadId: string;
  name: string;
  /** A same-origin path under /api/attachments/, or null. */
  avatarUrl: string | null;
  /** The bot's colour as #rrggbb, or null. */
  color: string | null;
  state: "idle" | "working" | "waiting";
  unread: boolean;
}

export interface DeskStripFeed {
  version: 1;
  bots: DeskStripBot[];
}

/** `supported` is false where an app cannot keep a window above others (Linux Wayland). */
export interface DeskStripState {
  on: boolean;
  supported: boolean;
}

/** The desktop app refuses a feed over these. electron/desk-strip.node-test.mjs keeps its copy equal. */
export const DESK_STRIP_LIMITS = { bots: 40, name: 80, id: 128 } as const;
