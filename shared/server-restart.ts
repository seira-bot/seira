// GET and POST /api/server/restart: the Restart action of the Power button on a self-hosted server's page, for the
// server's admins.

/** Why a restart is refused now, while the server offers one. `moving`: a move holds the data. `updating`: a server update
 * runs. `too-soon`: the server started less than a minute ago. `restarting`: a restart was already asked for. */
export type ServerRestartWait = "moving" | "updating" | "too-soon" | "restarting";

export interface ServerRestartStatus {
  /** This server restarts from the app: it is self-hosted, this computer's app does not run it, and what started it
   * starts it again. */
  offered: boolean;
  /** When this server process started (ms since the epoch). A new value means the server restarted. */
  startedAt: number;
  wait?: ServerRestartWait;
  /** For `too-soon`: when a restart is allowed (ms since the epoch). */
  retryAt?: number;
}
