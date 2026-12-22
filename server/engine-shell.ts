import { narrowsNativeTools } from "../shared/tool-scope.ts";
import { BUILT_IN_DRIVERS } from "./drivers/builtIn.ts";
import { splitCliString } from "./env-path.ts";

/** Engines whose own settings can send commands to a container or another machine while the CLI runs here. */
const SHELL_CAN_BE_ELSEWHERE: ReadonlySet<string> = new Set(["hermesAgent"]);

/** Whether this engine is known to have a shell on this server's own machine: its own CLI (`defaultCli`, none for an API
 * engine), which Seira starts here. Any other command can start it elsewhere (`ssh host codex`, a wrapper script), and a
 * narrowed tool selection can leave the shell out, so those are not known. A wrapper with the CLI's own name is not seen. */
export function engineShellRunsHere(
  engine: { driverKind: string; defaultCli: unknown; config?: unknown }, toolScope?: unknown,
): boolean {
  const { cli, tools, disallowedTools } = (engine.config ?? {}) as { cli?: unknown; tools?: unknown; disallowedTools?: unknown };
  if (typeof engine.defaultCli !== "string" || !engine.defaultCli || SHELL_CAN_BE_ELSEWHERE.has(engine.driverKind)) return false;
  if (narrowsNativeTools(toolScope) || tools !== undefined || (Array.isArray(disallowedTools) && disallowedTools.length)) return false;
  if (cli === undefined || cli === "") return true;
  if (typeof cli !== "string") return false;
  const command = splitCliString(cli);
  const name = command[0]?.split(/[\\/]/).at(-1)?.replace(/\.(?:exe|cmd)$/i, "");
  return command.length === 1 && name === engine.defaultCli;
}

/** For surfacePrompt: whether this bot's own shell is known to run on this computer. Undefined with computer access Off. */
export function hostShellOf(
  instance: { driverKind: string; instanceId: string }, bot: { computer?: unknown; toolScope?: unknown }, configs: Record<string, { config?: unknown } | undefined>,
): { runsHere: boolean; platform: NodeJS.Platform } | undefined {
  if (bot.computer === "off") return undefined;
  const defaults = BUILT_IN_DRIVERS.find((driver) => driver.driverKind === instance.driverKind)?.defaultConfig() as { cli?: unknown } | undefined;
  return { runsHere: engineShellRunsHere({ driverKind: instance.driverKind, defaultCli: defaults?.cli, config: configs[instance.instanceId]?.config }, bot.toolScope), platform: process.platform };
}
