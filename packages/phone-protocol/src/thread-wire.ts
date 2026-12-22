/** The fields that place a room message in a thread. */
export interface ThreadLineFields {
  /** The room message this line is a thread reply to. It is always the thread's root, never a reply, so a thread has one level. Absent on a line outside any thread. */
  threadRootId?: string;
  /** On a thread reply only: the person also sent it to the room, so the room shows it as a copy that links to the thread, and a turn in the room reads it. */
  alsoInRoom?: boolean;
  /** Read-only: on a thread's root message, how many lines belong to its thread. Set when a page is built, never stored. Absent when none. */
  replyCount?: number;
}
