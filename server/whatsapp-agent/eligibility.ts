// Where WhatsApp agents may run and who may set them up. Security: an agent's turns run as the server's owner, so only
// a server one person uses qualifies, and only that person may connect, test or restore it.
import { ownServerOwner, oneOwner } from "../own-home.ts";
import type { RequestAuth } from "../request-auth.ts";

/** Facts about this server, read live at each request and each start. */
export interface WhatsAppAgentServer {
  /** A hosted workspace: an organization runs it for its members. */
  hosted: boolean;
  /** Members of a hosted workspace act with full access. */
  sharedFullAccess: boolean;
  /** A team's Cloud. */
  team: boolean;
  /** A Cloud that Seira runs for one person. */
  personalCloud: boolean;
  /** Others sign in here: a team, an organization's members, or members on the sign-in list. */
  shared: boolean;
  /** The sign-in list's admins: addresses, or "@domain" for everyone there. */
  admins: readonly string[];
}

/** Never a hosted or shared workspace (full access included) or a team's Cloud; else nobody but one person signs in. */
export function whatsappAgentAllowed(server: WhatsAppAgentServer): boolean {
  if (server.hosted || server.sharedFullAccess || server.team) return false;
  return oneOwner({ managed: false, shared: server.shared, admins: server.admins });
}

/** The request comes from that one person: their own session, or on their own computer the app itself. */
export function whatsappAgentOwner(server: WhatsAppAgentServer, auth: RequestAuth): boolean {
  if (!whatsappAgentAllowed(server) || !auth.scopes.includes("admin")) return false;
  if (auth.kind === "session" && auth.session.token) return false;
  if (server.personalCloud) return auth.kind === "session";
  if (auth.kind === "loopback") return auth.trust !== "service";
  return ownServerOwner({ managed: false, shared: server.shared, admins: server.admins }, auth);
}

export function whatsappAgentPolicy(read: () => WhatsAppAgentServer): { available(): boolean; owner(auth: RequestAuth): boolean } {
  return { available: () => whatsappAgentAllowed(read()), owner: (auth) => whatsappAgentOwner(read(), auth) };
}
