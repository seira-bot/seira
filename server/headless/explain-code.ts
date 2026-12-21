import { explainErrorCode } from "../error-docs.ts";
import { EXIT, usageError } from "./args.ts";
import type { VerbContext, VerbOutcome } from "./context.ts";

export async function explainCodeVerb(ctx: VerbContext): Promise<VerbOutcome> {
  const asked = ctx.positionals[0]?.trim();
  if (!asked) throw usageError("name an error code", "seira explain SEI-AUTH-101");
  const found = explainErrorCode(asked);
  if (!found) throw usageError(`${asked} is not a Seira error code`, "codes look like SEI-AUTH-101; the list is in docs/errors");
  const human = [
    `${found.code}  ${found.area}: ${found.areaCovers}`,
    `${found.className}. ${found.whoActs}`,
    found.retired ? `Retired: Seira no longer sends this code. It meant: ${found.text}` : `${found.check ? "The doctor finds" : "You see"}: ${found.text}`,
    ...(found.check ? [`Check: ${found.check.id} of ${found.check.command}`] : []),
    `More: ${found.docs}`,
  ];
  return { result: found, exitCode: EXIT.done, human };
}
