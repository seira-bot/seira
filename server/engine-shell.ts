import { splitCliString } from "./env-path.ts";
import { launchesThroughWsl } from "./harness/wsl-launch.ts";
import { supportsWorkspaceFiles } from "./workspace.ts";

/** Whether the shell of this engine is known to run on this server's own machine: a CLI engine that Seira starts here
 * itself. An API engine has no shell, and a custom command (`ssh host codex`, `wsl codex`, `docker exec …`) can start the
 * engine on another machine, so neither counts; nor does a custom ACP agent, whose command is the person's own. */
export function engineShellRunsHere(driverKind: string, config: unknown, platform: NodeJS.Platform = process.platform): boolean {
  if (!supportsWorkspaceFiles(driverKind) || driverKind === "customAcp") return false;
  const cli = (config as { cli?: unknown } | null | undefined)?.cli;
  if (cli === undefined || cli === "") return true;
  return typeof cli === "string" && splitCliString(cli).length === 1 && !launchesThroughWsl(cli, platform);
}
