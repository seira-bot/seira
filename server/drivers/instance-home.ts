import { join, resolve } from "node:path";
import { DATA_DIR } from "../config.ts";

/** `path` when it is the engine folder Seira makes for this instance below the data folder: an added account or a direct
 * endpoint, a company provider, or a hosted provider. Security: the bot box gives a limited bot this folder, so it is
 * compared with the instance's own paths, and another instance's folder is never one. */
export function instanceHome(instanceId: string, path: string | undefined, dataDir = DATA_DIR): string | undefined {
  if (!path || !/^[\w.-]+$/.test(instanceId)) return undefined;
  const providers = join(resolve(dataDir), "providers");
  return [
    join(providers, instanceId),
    join(providers, "company", instanceId, "claude"),
    join(providers, "company", instanceId, "codex"),
    join(providers, "hosted", instanceId),
  ].find((own) => own === resolve(path));
}
