import type { RequestAuth } from "../request-auth.ts";
import { signedInAdmin } from "../routes/estate-connection.ts";
import type { DocumentWiringDeps } from "../host/document-wiring.ts";

/** Security: a turn is no person. A bot's shell can reach a server that trusts its own machine, so there only a signed-in admin counts;
 * in the desktop app every change carries the app's own token, and a read shows no more than the document itself. The service gives no credential for the channel yet, so nothing is offered. */
export function guestService(deps: { origin: string | null | undefined; team: boolean; desktop: boolean; scopes: (sessionId: string) => readonly string[] | undefined }): Pick<DocumentWiringDeps, "guests"> {
  const { origin, team, desktop, scopes } = deps;
  if (!origin) return {};
  const person = (auth: RequestAuth) => (auth.kind === "session"
    ? signedInAdmin(auth) && scopes(auth.session.id)?.includes("admin") === true
    : desktop && auth.companionDevice === undefined);
  return { guests: { origin, team, person, credential: () => null } };
}
