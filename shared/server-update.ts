// GET and POST /api/updates/server: the Update server button in Settings → Updates, for the server's admins.

/**
 * `button`: this server can be updated from the app (a Docker Compose install with deploy/update-runner.sh on its host, or an npm service with deploy/service-update-runner.sh).
 * `command`: it cannot, or the server follows every release (SEIRA_UPDATE_CHANNEL=newest), which update.sh does not take;
 *   `command` is what to run on the server instead.
 * `held`: the host's own policy holds updates (`"updates": "hold"` in /etc/seira/policy.json).
 * `none`: updated for its owner (this computer's app, or a Cloud we run): no button and no command.
 */
export type ServerUpdateMode = "button" | "command" | "held" | "none";

/** How the last request went. `requested`: written, not yet taken by the host. `not-started`: the host never took it.
 * `uncertain`: the host took it, and no report of this request came back; new bot turns stay held until a report that carries its id arrives or an admin closes it.
 * `unconfirmed`: an uncertain update was closed, by an admin or once the host said that nothing runs; it is not a success. */
export type ServerUpdateOutcome =
  | "requested"
  | "running"
  | "updated"
  | "unchanged"
  | "rolled-back"
  | "rollback-failed"
  | "not-changed"
  | "not-started"
  | "uncertain"
  | "unconfirmed";

/** Why an update changed nothing (`not-changed`), as the host's runner said it. */
/** `not-retried`: the stable version rolled back on this server before, and is not tried again from the app. `stale`: a
 * checkout's update.sh is newer than root's copy the button runs. `unreleased`: the server runs a build of main. `unsafe`:
 * the install's folder, or one above it, can be changed by someone other than root and its owner. `no-room`: not enough
 * free disk for a copy of the data. */
export type ServerUpdateReason =
  | "busy" | "refused" | "older" | "held" | "too-soon" | "no-updater" | "failed" | "not-retried" | "stale" | "unreleased" | "unsafe" | "no-room";

export interface ServerUpdateBackup {
  /** The host reports the creation time in milliseconds since the epoch. */
  createdAt: number;
  sizeMiB: number;
  token: string;
}

export interface ServerUpdateStorage {
  /** The host measured this space on the disk for the backup. */
  space?: {
    neededMiB: number;
    freeMiB: number;
    /** The host selected this automatic backup for possible removal. */
    backup?: ServerUpdateBackup;
  };
  storageError?: "create" | "measure" | "changed" | "remove" | "journal";
  /** The host removed the selected backup, even if the update later failed. */
  backupRemoved?: boolean;
}

export interface ServerUpdateRun extends ServerUpdateStorage {
  outcome: ServerUpdateOutcome;
  reason?: ServerUpdateReason;
  /** The version that ran when the update was asked for, and the one that answers now. */
  from: string;
  to?: string;
  /** The version the host's runner tried, when it says. */
  target?: string;
  /** For `unsafe`: the folder that failed, as "PATH user:group mode". */
  detail?: string;
  /** For `unconfirmed`: no admin closed it. The server did, once the host said that nothing runs. */
  unreported?: true;
  /** When it was asked for (ms since the epoch). */
  at: number;
  /** The asker's name for the request, as POST sent it. */
  id?: string;
}

/** The body of POST /api/updates/server. `id`: the asker's name for this request, which `run.id` repeats.
 * `interrupt`: the person accepted that running bot turns stop. */
export interface ServerUpdateRequest {
  id?: string;
  interrupt?: boolean;
  /** The admin approved removal of the backup that this token identifies for one update attempt. */
  cleanup?: string;
  /** Close an update whose outcome is `uncertain`, instead of asking for one. */
  resolve?: boolean;
}

export interface ServerUpdateStatus {
  mode: ServerUpdateMode;
  current: string;
  latest?: string;
  available: boolean;
  command?: string;
  /** Where the host's runner lives: a Docker install or an npm service. */
  layout?: "docker" | "service";
  /** What puts the version from before the last update back, run on the server by hand. */
  rollback?: string;
  /** What shows the server's own log on the host, when it does not come back. */
  logs?: string;
  /** What refreshes the button's copy of update.sh on the host; with `no-runner`, what puts the runner in place. */
  setup?: string;
  /** `unreleased`: the server runs a build of main, which the button does not update; `command` moves it to stable.
   * `no-runner`: an npm service whose host has no runner; `setup` installs it, for the Update server button and automatic updates. */
  why?: "unreleased" | "no-runner" | "old-runner";
  /** Turns running now, which an update stops. */
  activeTurns: number;
  run?: ServerUpdateRun;
  /** The next ordinary update can start at this time (ms since the epoch). */
  retryAt?: number;
}
