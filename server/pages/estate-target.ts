import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { ESTATE_TARGETS, type EstateTarget, type EstateTargetStatus } from "../../shared/estate-target.ts";
import { writeFileDurably } from "../atomic.ts";
import type { OwnEstatesAddress } from "./own-estates.ts";

/** In the data folder, and in no backup: the choice is about this server's own ways to publish. */
export const ESTATE_TARGET_FILE = "estate-target.json";
/** No publish goes over the Estates connection yet. While this is false, Seira links are never offered or used. */
const PUBLISHES_OVER_CONNECTION = false;

const fileSchema = z.object({ version: z.literal(1), target: z.enum(ESTATE_TARGETS) });

/** Where new Estates of a self-hosted server go. An Estate that is online stays where it was published.
 * Security: a choice that stops working is not replaced by the other way, which other people may be able to open. */
export function createEstateTarget(deps: { dataDir: string; address: OwnEstatesAddress | null; connected(): boolean; publishesOverConnection?: boolean }) {
  const { address } = deps, overConnection = deps.publishesOverConnection ?? PUBLISHES_OVER_CONNECTION;
  const file = join(deps.dataDir, ESTATE_TARGET_FILE);
  const read = (): EstateTarget | null => {
    try {
      return fileSchema.parse(JSON.parse(readFileSync(file, "utf8"))).target;
    } catch {
      return null;
    }
  };
  let chosen = read();
  const linksWork = () => overConnection && deps.connected();
  const works = (target: EstateTarget) => (target === "server" ? address !== null : linksWork());
  const current = (): EstateTarget | null => (chosen ? (works(chosen) ? chosen : null) : ESTATE_TARGETS.find(works) ?? null);

  return {
    current,
    linksWork,
    chosen: () => chosen,
    status: (): EstateTargetStatus => ({ server: address ? { address: address.origin, audience: address.audience } : null, link: linksWork(), target: current(), chosen }),
    /** False when that way does not work now; nothing changes then. */
    choose(target: EstateTarget): boolean {
      if (!works(target)) return false;
      writeFileDurably(file, JSON.stringify({ version: 1, target }), { mode: 0o600 });
      chosen = target;
      return true;
    },
  };
}
export type EstateTargetChoice = ReturnType<typeof createEstateTarget>;
