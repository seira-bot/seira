import { statSync } from "node:fs";

import type { CloneMove } from "../clone-move/clone-move.ts";
import { createIncomingCopy } from "../clone-move/incoming.ts";
import { inUse, type InUseDeps } from "../clone-move/in-use.ts";
import { createCloneSource } from "../clone-move/source.ts";
import { createCloneTarget } from "../clone-move/target.ts";
import { ENGINE_RUNS_DIR, unknownEngineRuns } from "../engine-records.ts";
import { PublicError } from "../public-error.ts";
import { LIFECYCLE_HOLD_TEXT, type ServerLifecycle } from "../server-lifecycle.ts";
import { dockerRunnerSetup, type HostRunner, serviceRunnerSetup } from "../server-update.ts";
import type { SessionRegistry } from "../sessions.ts";
import type { InstallKind } from "../update-check.ts";
import { assertLocalAuthOutsideSnapshot, createWorkspaceBackup, removeWorkspaceBackupJob, type WorkspaceRestoreResult } from "../workspace-backup.ts";
import type { CloneHost } from "./clone-host.ts";

export interface CloneWiringDeps extends InUseDeps {
  /** Only a server of the person's own takes part: not the desktop app, a Cloud or a hosted workspace. */
  selfHosted: boolean;
  version: string;
  move: CloneMove;
  host: CloneHost;
  /** This server's bots moved away, so a clone has nothing to do here. */
  moved(): boolean;
  updates(): UpdatesFrom;
  lifecycle: Pick<ServerLifecycle, "hold" | "holdApartFromMove" | "exclusive">;
  sessions: Pick<SessionRegistry, "spendCode">;
  /** The last restore, as this server read it at its start. */
  restored: WorkspaceRestoreResult;
  /** Runs `work` while nothing else uses the workspace; with `keepLocked`, nothing does until the next start. */
  exclusive<T>(work: () => Promise<T>, keepLocked?: boolean): Promise<T>;
  /** Null where nothing starts this server again after it stops. */
  restart: (() => void) | null;
  platform?: NodeJS.Platform;
}

/** What updates this server from outside it. */
export interface UpdatesFrom {
  install: InstallKind;
  /** The helper on the server's computer, when it says what it is. */
  runner: HostRunner | null;
  /** This server has or should have a helper: it runs as a service, or a helper left a file that can't be read. */
  expected: boolean;
}

/** Why an update that fails could put back a server that must stay off, or null. A helper that can't be read counts. */
function updateProblem({ install, runner, expected }: UpdatesFrom, version: string): string | null {
  if (runner?.clone) return null;
  const old = "The update helper on this server's computer is too old: after a failed update it could bring back a server that must stay off.";
  if (runner) {
    const setup = runner.layout === "service" ? serviceRunnerSetup(version) : dockerRunnerSetup(runner.dir, runner.layout, version);
    return `${old} Update the helper${setup ? ` with this command: ${setup}` : ""}`;
  }
  const unknown = "This server can't tell whether a failed update could bring back a server that must stay off.";
  if (install === "docker") return `${unknown} Set up the update helper: in the folder of this server's compose file, run sudo ./update-runner.sh --install.`;
  if (install === "podman-service") return `${unknown} A server that the Podman installer set up can't be cloned yet.`;
  if (install === "npm" && expected) {
    const setup = serviceRunnerSetup(version);
    return `${unknown} Set up the update helper${setup ? ` with this command: ${setup}` : ""}`;
  }
  return null;
}

/** Why this server can't take part in a clone, or null. */
export function cloneProblem({ platform = process.platform, updates, version, dataDir, moved }: Pick<CloneWiringDeps, "platform" | "updates" | "version" | "dataDir" | "moved">): string | null {
  if (platform === "win32") return "A server on Windows can't be cloned yet, because it can't tell whether all its programs have ended. Use a server on Linux or macOS.";
  if (moved()) return "This server's bots moved to another place, so it can't take part in a clone.";
  const said = updateProblem(updates(), version);
  if (said) return said;
  // The copy of the data would refuse this too, but only once the old server has stopped.
  try { assertLocalAuthOutsideSnapshot(dataDir); } catch (error) { return (error as Error).message; }
  const [unknown] = unknownEngineRuns(dataDir);
  if (unknown) return `This server can't tell whether programs from an earlier run have ended. Restart its computer, delete the folder ${ENGINE_RUNS_DIR}/${unknown} in the server's data folder, then try again.`;
  return null;
}

/** Both sides of a clone for this server, or null where it can't have one. */
export function cloneSides(deps: CloneWiringDeps) {
  if (!deps.selfHosted) return { source: null, target: null, copy: null };
  const { move, host, lifecycle, sessions, version, dataDir, restored, exclusive } = deps;
  const problem = () => cloneProblem(deps);
  const whileIdle = <T>(work: () => Promise<T>): Promise<T> => lifecycle.exclusive(async () => {
    // A server that an ended clone still holds counts as moving, and is free for the next one.
    const hold = await (move.held() ? lifecycle.holdApartFromMove() : lifecycle.hold());
    if (hold) throw new PublicError(LIFECYCLE_HOLD_TEXT[hold], 409);
    return work();
  });
  const restart = deps.restart ?? (() => console.warn("clone move: restart this server by hand, so that it puts a clone's data in place or removes it."));
  const source = createCloneSource({
    move, host, version, problem, whileIdle,
    data: {
      exportData: (operation, password, signal, leaveOut) => exclusive(async () => {
        const { path, sha256 } = await createWorkspaceBackup(dataDir, { password, clientState: {}, appVersion: version, skipProblems: leaveOut }, { jobId: operation, signal });
        return { path, sha256, bytes: statSync(path).size };
      }),
      removeExport: (id) => removeWorkspaceBackupJob(dataDir, id),
    },
  });
  const copy = createIncomingCopy({ dataDir, version, move, restart, restored: () => restored.restored ? restored.id ?? null : null, exclusive: (work) => exclusive(work, true) });
  const target = createCloneTarget({
    move, host, version, copy, problem, whileIdle, restart, inUse: () => inUse(deps),
    spendCode: (code, from) => sessions.spendCode({ code, source: from }),
    needs: () => restored.restored ? restored.needsAction ?? [] : [],
  });
  target.watch();
  return { source, target, copy };
}
