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

export const HISTORY_AGES = [7, 30, 90] as const;
export type HistoryAge = typeof HISTORY_AGES[number];

/** GET /api/storage/history: what a clear would remove now. */
export interface HistoryPreview {
  threads: number;
  /** Conversations that match but run now; a clear leaves them. */
  running: number;
  bytes: number;
  /** Epoch ms: the clear takes only conversations with no activity after it. */
  before: number;
}

/** POST /api/storage/history/clear */
export interface HistoryCleared {
  cleared: number;
  running: number;
  /** Cleared conversations with a file that could not be removed. */
  filesLeft: number;
  /** Conversations that are out of reach but not removed yet; Seira goes on later. */
  pending: number;
  freedBytes: number;
}
