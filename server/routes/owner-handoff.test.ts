import { describe, expect, it, vi } from "vitest";

import { requiredScope, serviceAllowed, type RequestAuth } from "../request-auth.ts";
import { createOwnerHandoffRoutes, OWNER_HANDOFF_PATH } from "./owner-handoff.ts";
import { PASS, type RouteContext } from "./table.ts";

const session = (extra: object = {}, scopes = ["admin", "client"]) => ({ kind: "session", via: "cookie", scopes, session: { id: "s1", scopes, ...extra } }) as unknown as RequestAuth;

async function ask(method: string, auth: RequestAuth, body: unknown = { on: true }, { key = true, soleOwner = false, there = true } = {}) {
  const status = { key: true, ready: true };
  const handoff = { status: vi.fn(() => status), ownerEmail: vi.fn(() => (key ? "ada@example.test" : null)), turnOn: vi.fn(() => status), turnOff: vi.fn(() => status) };
  const audit = vi.fn(), json = vi.fn();
  const out = await createOwnerHandoffRoutes({ handoff: there ? handoff as never : null, soleOwner: () => soleOwner, audit })({
    req: {}, res: { setHeader: vi.fn() }, url: new URL("http://x"), path: OWNER_HANDOFF_PATH, method, auth, json, readBody: async () => body,
  } as unknown as RouteContext);
  return { out, handoff, audit, status: json.mock.calls[0]?.[1] as number | undefined };
}

describe("who may turn the owner hand-off on", () => {
  const owner = session({ email: "Ada@example.test" });

  it("the owner in the record, by email or by an earlier hand-off", async () => {
    for (const auth of [owner, session({ owner: "ada@example.test" })]) {
      const done = await ask("POST", auth, { on: true, acceptBotsOutsideBox: true });
      expect(done.status).toBe(200);
      expect(done.handoff.turnOn).toHaveBeenCalledWith({ acceptBotsOutsideBox: true });
      expect(done.audit.mock.calls[0]?.[2]).toMatchObject({ action: "owner-handoff.on-outside-box" });
    }
  });

  it("a paired device without an address, only where nobody else signs in", async () => {
    expect((await ask("POST", session(), undefined, { soleOwner: true })).status).toBe(200);
    expect((await ask("POST", session(), undefined, { soleOwner: false })).status).toBe(403);
  });

  const refused: Array<[string, RequestAuth]> = [
    ["another admin", session({ email: "eve@example.test" })],
    ["the owner's script token", session({ email: "ada@example.test", token: true })],
    ["a session without the admin scope", session({ email: "ada@example.test" }, ["client"])],
    ["a local request without a session", { kind: "loopback", scopes: ["admin", "client"] }],
  ];
  for (const [who, auth] of refused) {
    it(`never ${who}`, async () => {
      const { status, handoff, audit } = await ask("POST", auth, { on: true, acceptBotsOutsideBox: true }, { soleOwner: true });
      expect(status).toBe(403);
      expect(handoff.turnOn).not.toHaveBeenCalled();
      expect(audit).not.toHaveBeenCalled();
    });
  }

  it("any signed-in admin may turn it off", async () => {
    const done = await ask("POST", session({ email: "eve@example.test" }), { on: false });
    expect(done.status).toBe(200);
    expect(done.handoff.turnOff).toHaveBeenCalled();
    expect(done.audit.mock.calls[0]?.[2]).toMatchObject({ action: "owner-handoff.off" });
  });

  it("refuses a body that does not say, and a server without a key", async () => {
    for (const body of [null, {}, { on: "true" }, { on: true, acceptBotsOutsideBox: 1 }]) expect((await ask("POST", owner, body)).status).toBe(400);
    expect((await ask("POST", owner, { on: true }, { key: false })).status).toBe(409);
  });

  it("is admin-only at the gate, and not there on a server that is not self-hosted", async () => {
    for (const method of ["GET", "POST"]) {
      expect(requiredScope(method, OWNER_HANDOFF_PATH)).toBe("admin");
      expect(serviceAllowed(method, OWNER_HANDOFF_PATH)).toBe(false);
    }
    expect((await ask("GET", owner, null, { there: false })).out).toBe(PASS);
  });
});
