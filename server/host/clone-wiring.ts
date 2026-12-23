import { readdirSync } from "node:fs";
import { join } from "node:path";

import { replacedByClone } from "../clone-move/clean-up.ts";
import type { CloneMove } from "../clone-move/clone-move.ts";
import { createCloneSource } from "../clone-move/source.ts";
import { createCloneTarget } from "../clone-move/target.ts";
import { ENGINE_RUNS_DIR, unknownEngineRuns } from "../engine-records.ts";
import { PublicError } from "../public-error.ts";
import { LIFECYCLE_HOLD_TEXT, type ServerLifecycle } from "../server-lifecycle.ts";
import { dockerRunnerSetup, type HostRunner, serviceRunnerSetup } from "../server-update.ts";
import type { SessionRegistry } from "../sessions.ts";
import type { Store } from "../store.ts";
import type { CloneHost } from "./clone-host.ts";

export interface CloneWiringDeps {
  /** Only a server of the person's own takes part: not the desktop app, a Cloud or a hosted workspace. */
  selfHosted: boolean;
  dataDir: string;
  version: string;
  move: CloneMove;
  host: CloneHost;
  /** This server's bots moved away, so a clone has nothing to do here. */
  moved(): boolean;
  runner(): HostRunner | null;
  lifecycle: Pick<ServerLifecycle, "hold" | "exclusive">;
  sessions: Pick<SessionRegistry, "exchange" | "revoke">;
  store: Pick<Store, "bots" | "groups" | "messagesFor" | "tasks">;
  /** Routines, webhooks and the like, on or off. */
  automations(): number;
  /** Null where nothing starts this server again after it stops. */
  restart: (() => void) | null;
  platform?: NodeJS.Platform;
}

/** Folders that a new server fills by itself, its first bot's look around included. A file in any other one is somebody's. */
const EMPTY_SERVER_FOLDERS = new Set(["admin-activity", "ai-import", "bots", "events", "hook-tokens", "logs", "memory-journal", "native", "skill-state", "task-workspaces", "usage", "workspaces"]);

/** Why this server can't take part in a clone, or null. */
export function cloneProblem({ platform = process.platform, runner, version, dataDir, moved }: Pick<CloneWiringDeps, "platform" | "runner" | "version" | "dataDir" | "moved">): string | null {
  if (platform === "win32") return "A server on Windows can't be cloned yet, because it can't tell whether all its programs have ended. Use a server on Linux or macOS.";
  if (moved()) return "This server's bots moved to another place, so it can't take part in a clone.";
  const updater = runner();
  if (updater && !updater.clone) {
    const setup = updater.layout === "service" ? serviceRunnerSetup(version) : dockerRunnerSetup(updater.dir, updater.layout, version);
    return `The update helper on this server's computer is too old: after a failed update it could bring back a server that must stay off. Update the helper${setup ? ` with this command: ${setup}` : ""}`;
  }
  const [unknown] = unknownEngineRuns(dataDir);
  if (unknown) return `This server can't tell whether programs from an earlier run have ended. Restart its computer, delete the folder ${ENGINE_RUNS_DIR}/${unknown} in the server's data folder, then try again.`;
  return null;
}

/** Whether anyone used this server: a clone would replace what they made. */
export function occupied({ dataDir, store, automations }: Pick<CloneWiringDeps, "dataDir" | "store" | "automations">): boolean {
  const [first, ...others] = store.bots;
  if (others.length || store.groups.length || automations() > 0) return true;
  if (first && (!first.defaultBot || store.tasks(first.id).length > 1 || store.messagesFor(first.threadId).some((message) => message.role === "user"))) return true;
  const holds = (path: string): boolean => readdirSync(path, { withFileTypes: true }).some((entry) => !entry.isDirectory() || holds(join(path, entry.name)));
  return replacedByClone(dataDir).some((name) => {
    if (EMPTY_SERVER_FOLDERS.has(name) || name.startsWith(".")) return false;
    try { return holds(join(dataDir, name)); } catch (error) { return !["ENOTDIR", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? ""); }
  });
}

/** Both sides of a clone for this server, or null where it can't have one. */
export function cloneSides(deps: CloneWiringDeps) {
  if (!deps.selfHosted) return { source: null, target: null };
  const { move, host, lifecycle, sessions } = deps;
  const problem = () => cloneProblem(deps);
  const whileIdle = <T>(work: () => Promise<T>): Promise<T> => lifecycle.exclusive(async () => {
    const hold = await lifecycle.hold();
    // A server that an ended clone still holds counts as moving, and is free for the next one.
    if (hold && hold !== "moving") throw new PublicError(LIFECYCLE_HOLD_TEXT[hold], 409);
    return work();
  });
  const source = createCloneSource({ move, host, problem, whileIdle });
  const target = createCloneTarget({
    move, host, problem, whileIdle, occupied: () => occupied(deps),
    pair: { redeem: (code, from) => sessions.exchange({ code, label: "Clone from another server", source: from }), end: (id) => { sessions.revoke(id); } },
    restart: deps.restart ?? (() => console.warn("clone move: a clone to this server has ended. Restart the server to remove what it brought.")),
  });
  target.watch();
  return { source, target };
}
