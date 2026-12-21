/** Disk space one bot uses, in bytes. Sizes only: never a path. */
export interface BotStorage {
  botId: string;
  name: string;
  /** Its own folder: memory, skills, and its memory layers. */
  botFolderBytes: number;
  /** Its conversations' work folders, tool results, uploads they name, checkpoints and box uploads. */
  threadFilesBytes: number;
  /** Engine session files of the sessions its turns ran in. */
  engineSessionsBytes: number;
  totalBytes: number;
}

/** GET /api/storage: the bots the viewer may manage, biggest first, and the space that belongs to no bot. */
export interface StorageReport {
  bots: BotStorage[];
  /** Update downloads the desktop app keeps. */
  updaterBytes: number;
  /** Seira's own temporary files. */
  tmpBytes: number;
  measuredAt: number;
}
