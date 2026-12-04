import type { IncomingMessage, ServerResponse } from "node:http";

import { signInEnabled, type SignInAllowList } from "../account-signin.ts";
import { createPasskeyEnrollment } from "../passkey-enrollment.ts";
import { createPasskeyStore } from "../passkeys.ts";
import type { PeopleLimit } from "../people-limit.ts";
import { createPasskeyChallenges, passkeySignInRoute } from "../routes/passkey-sign-in.ts";
import { createPasskeyRoutes } from "../routes/passkeys.ts";
import type { SessionRegistry } from "../sessions.ts";
import { trustedRp } from "../webauthn.ts";

export interface PasskeyHostDeps {
  dataDir: string;
  sessions: SessionRegistry;
  /** The people limit reads the passkey store as it starts, so it is made after this host. */
  people(): Pick<PeopleLimit, "admit" | "wasRemoved">;
  lists(): SignInAllowList;
  cookieName: string;
  cloudHome: boolean;
  /** False on a Cloud home, a Team Cloud and a hosted workspace. */
  allowed(): boolean;
  /** The addresses this server answers at. Only the https ones can carry a passkey. */
  addresses(): ReadonlyArray<string | null | undefined>;
  serverName(): string;
  /** The environment that a passkey sign-in answers with. */
  environment(): unknown;
}

export function createPasskeyHost(deps: PasskeyHostDeps) {
  const store = createPasskeyStore({ dataDir: deps.dataDir });
  const challenges = createPasskeyChallenges();
  const enrollment = createPasskeyEnrollment();
  try {
    deps.sessions.revokePasskeys((id) => store.find(id) === undefined);
  } catch {
    console.error("Could not save the end of sessions whose passkey is gone.");
  }
  const people = { admit: (email: string) => deps.people().admit(email), wasRemoved: (email: string) => deps.people().wasRemoved(email) };
  const origins = (): string[] => [...new Set(deps.addresses().filter((origin): origin is string => typeof origin === "string" && origin.startsWith("https://")))];
  const offered = (): boolean => deps.allowed() && signInEnabled(deps.lists()) && origins().some((origin) => trustedRp(origin, [origin]) !== null);
  const routes = createPasskeyRoutes({ offered, origins, store, challenges, enrollment, sessions: deps.sessions, people, lists: deps.lists, serverName: deps.serverName });
  const signInDeps = { cloudHome: deps.cloudHome, offered, origins, store, challenges, sessions: deps.sessions, people, lists: deps.lists, cookieName: deps.cookieName, environment: deps.environment };
  return {
    store,
    enrollment,
    offered,
    routes,
    signIn: (req: IncomingMessage, res: ServerResponse, path: string, method: string) => passkeySignInRoute(signInDeps, req, res, path, method),
  };
}
