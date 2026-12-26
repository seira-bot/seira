import type { CompanionEndpointsSnapshot, PairedPhoneList } from "../../shared/wire.ts";
import { isPairedDeviceSession, type SessionRegistry } from "../sessions.ts";
import { PASS, type RouteHandler } from "./table.ts";

export const COMPANION_ENDPOINTS_PATH = "/api/companion/endpoints";
export const PAIRED_PHONES_PATH = "/api/companion/devices";

/** GET /api/companion/endpoints: every route a paired phone can use to reach this server, so it can refresh the routes
 * it stored at pairing. GET /api/companion/devices: the phones paired with this server, for a phone's settings page.
 * `request-auth.ts` lets a phone session read both. */
export function createCompanionEndpointRoutes(deps: {
  snapshot: () => CompanionEndpointsSnapshot;
  sessions: Pick<SessionRegistry, "list" | "record">;
}): RouteHandler {
  return async ({ res, path, method, auth, json }) => {
    if (path === PAIRED_PHONES_PATH) {
      if (method !== "GET") return json(res, 405, { error: "Use GET." });
      // A phone's own sign-in only: a local caller has no phone to answer as, and a browser has the device list.
      if (auth.kind !== "session" || auth.via !== "bearer" || !isPairedDeviceSession(auth.session)) return json(res, 404, { error: `no route: ${method} ${path}` });
      // Read again: the sign-in may have ended while this request waited.
      const current = deps.sessions.record(auth.session.id);
      if (!current) return json(res, 401, { error: "unauthorized: this session has expired or was revoked; pair this device again" });
      const asker = current.id;
      const shown = current.scopes.includes("admin") ? deps.sessions.list().map((session) => session.id) : [asker];
      // Security: each field is named here, so a field added to a session later never reaches a phone by itself.
      const devices = shown.flatMap((id) => {
        const record = deps.sessions.record(id);
        if (!record || !isPairedDeviceSession(record)) return [];
        return [{ name: record.label, pairedAt: record.createdAt, lastSeenAt: record.lastSeenAt, you: record.id === asker }];
      });
      return json(res, 200, { devices } satisfies PairedPhoneList);
    }
    if (path !== COMPANION_ENDPOINTS_PATH) return PASS;
    if (method !== "GET") return json(res, 405, { error: "Use GET." });
    return json(res, 200, deps.snapshot());
  };
}
