// GET and POST /api/server/restart: the Restart action of the Power button on a self-hosted server's page, for the
// server's admins.

/** Why a restart is refused now, while the server offers one. `moving`: a move holds the data. `updating`: a server update
 * runs. `restarting`: a restart was already asked for. `unknown`: the server could not read whether a move or an update
 * runs, so it refuses. `too-soon`: the server started less than a minute ago. */
export type ServerRestartWait = "moving" | "updating" | "restarting" | "unknown" | "too-soon";

export interface ServerRestartStatus {
  /** This server restarts from the app: it is self-hosted, this computer's app does not run it, and what started it
   * starts it again. */
  offered: boolean;
  /** When this server process started (ms since the epoch). A new value means the server restarted. */
  startedAt: number;
  /** Bot turns running now. A restart stops them, so POST refuses with `working` unless the body says `interrupt`. */
  activeTurns?: number;
  wait?: ServerRestartWait;
  /** For `too-soon`: when a restart is allowed (ms since the epoch). */
  retryAt?: number;
  /** How the last accepted restart ended, for the app that asked for it: `restarted` once a new process runs. */
  lastRequest?: ServerRestartOutcome;
}

export interface ServerRestartOutcome {
  id: string;
  result: "restarted" | "failed";
}

/** The body of POST /api/server/restart. `id`: the asker's name for this request, which `lastRequest` repeats.
 * `interrupt`: the person accepted that running bot turns stop. */
export interface ServerRestartRequest {
  id?: string;
  interrupt?: boolean;
}

export const SERVER_REQUEST_ID = /^[A-Za-z0-9-]{8,64}$/;
