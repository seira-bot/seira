import { describe, expect, it, vi } from "vitest";

import type { EstateConnection } from "../pages/estate-connection.ts";
import { requiredScope, type RequestAuth, serviceAllowed } from "../request-auth.ts";
import { createEstateConnectionRoutes, ESTATE_CONNECTION_PATH } from "./estate-connection.ts";
import { PASS, type RouteContext } from "./table.ts";

const session = (scopes: string[], extra: object = {}) => ({ kind: "session", via: "bearer", scopes, session: { id: "s1", scopes, ...extra } }) as unknown as RequestAuth;

async function ask(method: string, auth: RequestAuth, connected = true) {
  const connection = {
    status: vi.fn(() => ({ state: "none" })), start: vi.fn(async () => ({ state: "pending", expiresAt: 1 })), disconnect: vi.fn(async () => ({ revoked: true })),
  };
  const audit = vi.fn(), json = vi.fn();
  const out = await createEstateConnectionRoutes({ connection: connected ? connection as unknown as EstateConnection : null, adminSession: () => true, audit })({
    req: {}, res: { setHeader: vi.fn() }, url: new URL("http://x"), path: ESTATE_CONNECTION_PATH, method, auth, json, readBody: vi.fn(),
  } as unknown as RouteContext);
  return { out, connection, audit, status: json.mock.calls[0]?.[1] as number | undefined, body: json.mock.calls[0]?.[2] as unknown };
}

describe("who may use the Estates connection", () => {
  const refused: Array<[string, RequestAuth]> = [
    ["a member or guest", session(["client"])],
    ["an admin's script token", session(["admin", "client"], { token: true })],
    ["a local request without a session, under owner trust", { kind: "loopback", scopes: ["admin", "client"] }],
    ["a local request without a session, under service trust", { kind: "loopback", scopes: ["client"], trust: "service" }],
  ];
  for (const [who, auth] of refused) {
    it(`refuses ${who}`, async () => {
      for (const method of ["GET", "POST", "DELETE"]) {
        const { status, connection, audit } = await ask(method, auth);
        expect(status).toBe(403);
        for (const call of [...Object.values(connection), audit]) expect(call).not.toHaveBeenCalled();
      }
    });
  }

  it("is admin-only at the gate too", () => {
    for (const method of ["GET", "POST", "DELETE"]) {
      expect(requiredScope(method, ESTATE_CONNECTION_PATH)).toBe("admin");
      expect(serviceAllowed(method, ESTATE_CONNECTION_PATH)).toBe(false);
    }
  });

  it("takes a signed-in admin, and records what they did", async () => {
    const admin = session(["admin", "client"]);
    expect(await ask("GET", admin)).toMatchObject({ status: 200, body: { state: "none" } });
    const started = await ask("POST", admin);
    expect(started).toMatchObject({ status: 200, body: { state: "pending" } });
    expect(started.audit.mock.calls[0]?.[2]).toMatchObject({ action: "estates.request" });
    const gone = await ask("DELETE", admin);
    expect(gone).toMatchObject({ status: 200, body: { state: "none", revoked: true } });
    expect(gone.audit.mock.calls[0]?.[2]).toMatchObject({ action: "estates.disconnect" });
  });

  it("is not there on a server that is not self-hosted", async () => {
    expect((await ask("GET", session(["admin", "client"]), false)).out).toBe(PASS);
  });
});
