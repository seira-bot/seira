import type { CloneMove } from "../clone-move/clone-move.ts";
import { inUse, type InUseDeps } from "../clone-move/in-use.ts";
import { createCloneSource } from "../clone-move/source.ts";
import { createCloneTarget } from "../clone-move/target.ts";
import { ENGINE_RUNS_DIR, unknownEngineRuns } from "../engine-records.ts";
import { PublicError } from "../public-error.ts";
import { LIFECYCLE_HOLD_TEXT, type ServerLifecycle } from "../server-lifecycle.ts";
import { dockerRunnerSetup, type HostRunner, serviceRunnerSetup } from "../server-update.ts";
import type { SessionRegistry } from "../sessions.ts";
import type { InstallKind } from "../update-check.ts";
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
  const [unknown] = unknownEngineRuns(dataDir);
  if (unknown) return `This server can't tell whether programs from an earlier run have ended. Restart its computer, delete the folder ${ENGINE_RUNS_DIR}/${unknown} in the server's data folder, then try again.`;
  return null;
}

/** Both sides of a clone for this server, or null where it can't have one. */
export function cloneSides(deps: CloneWiringDeps) {
  if (!deps.selfHosted) return { source: null, target: null };
  const { move, host, lifecycle, sessions } = deps;
  const problem = () => cloneProblem(deps);
  const whileIdle = <T>(work: () => Promise<T>): Promise<T> => lifecycle.exclusive(async () => {
    // A server that an ended clone still holds counts as moving, and is free for the next one.
    const hold = await (move.held() ? lifecycle.holdApartFromMove() : lifecycle.hold());
    if (hold) throw new PublicError(LIFECYCLE_HOLD_TEXT[hold], 409);
    return work();
  });
  const source = createCloneSource({ move, host, problem, whileIdle });
  const target = createCloneTarget({
    move, host, problem, whileIdle, inUse: () => inUse(deps),
    spendCode: (code, from) => sessions.spendCode({ code, source: from }),
    restart: deps.restart ?? (() => console.warn("clone move: a clone to this server has ended. Restart the server to remove what it brought.")),
  });
  target.watch();
  return { source, target };
}
