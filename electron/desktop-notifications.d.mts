export interface DesktopNotificationNote {
  title: string;
  body: string;
  tag?: string;
  silent?: boolean;
  /** The bot's picture, on the page's own origin. */
  picture?: string;
  botId: string;
  threadId: string;
  /** The first message of a room's thread: a click opens that thread. An older app leaves it out of the click. */
  threadRootId?: string;
}

export interface DesktopNotificationsBridge {
  /** Resolves false when main shows nothing (no system support, or not this window's page): the page shows its own. */
  show(note: DesktopNotificationNote): Promise<boolean>;
  /** A click on one of them brought this page up: open that thread. */
  onOpen(cb: (target: { botId: string; threadId: string; threadRootId?: string }) => void): () => void;
}
