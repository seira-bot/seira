import { describe, expect, it, vi } from "vitest";

import { requiredScope, serviceAllowed, type RequestAuth } from "../request-auth.ts";
import { createOwnerHandoffRoutes, createOwnerHandoffSigned, OWNER_HANDOFF_PATH } from "./owner-handoff.ts";
import { PASS, type RouteContext } from "./table.ts";

const session = (extra: object = {}, scopes = ["admin", "client"]) => ({ kind: "session", via: "cookie", scopes, session: { id: "s1", scopes, ...extra } }) as unknown as RequestAuth;

async function ask(method: string, auth: RequestAuth, body: unknown = { on: true }, { key = true, admin = undefined as string | null | undefined, there = true, status = { key: true, ready: true, everyBotBoxed: true } as object } = {}) {
  const handoff = { status: vi.fn(() => status), ownerEmail: vi.fn(() => (key ? "ada@example.test" : null)), turnOn: vi.fn(() => status), turnOff: vi.fn(() => status) };
  const audit = vi.fn(), json = vi.fn();
  const out = await createOwnerHandoffRoutes({ handoff: there ? handoff as never : null, ownHome: { owner: () => admin !== undefined, ownServer: () => (admin === undefined ? null : { admin }) }, audit })({
    req: {}, res: { setHeader: vi.fn() }, url: new URL("http://x"), path: OWNER_HANDOFF_PATH, method, auth, json, readBody: async () => body,
  } as unknown as RouteContext);
  return { out, handoff, audit, status: json.mock.calls[0]?.[1] as number | undefined };
}

describe("who may turn the owner hand-off on", () => {
  const owner = session({ email: "Ada@example.test" });

  it("the owner in the record, by email or by an earlier hand-off", async () => {
    for (const auth of [owner, session({ owner: "ada@example.test" })]) {
      const done = await ask("POST", auth, { on: true, acceptBotsOutsideBox: true }, { status: { key: true, ready: true, everyBotBoxed: false } });
      expect(done.status).toBe(200);
      expect(done.handoff.turnOn).toHaveBeenCalledWith({ acceptBotsOutsideBox: true });
      expect(done.audit.mock.calls[0]?.[2]).toMatchObject({ action: "owner-handoff.on-outside-box" });
    }
  });

  it("a paired device without an address, only where nobody else signs in", async () => {
    for (const admin of [null, "ada@example.test"]) expect((await ask("POST", session(), undefined, { admin })).status).toBe(200);
    for (const admin of [undefined, "bob@example.test"]) expect((await ask("POST", session(), undefined, { admin })).status).toBe(403);
  });

  it("the owner at the end of the request, not at its start", async () => {
    let owner = "ada@example.test";
    const handoff = { status: vi.fn(), ownerEmail: () => owner, turnOn: vi.fn(), turnOff: vi.fn() }, json = vi.fn();
    await createOwnerHandoffRoutes({ handoff, ownHome: { owner: () => false, ownServer: () => null }, audit: vi.fn() })({
      req: {}, res: { setHeader: vi.fn() }, url: new URL("http://x"), path: OWNER_HANDOFF_PATH, method: "POST", auth: session({ email: "ada@example.test" }), json,
      readBody: async () => { owner = "new@example.test"; return { on: true, acceptBotsOutsideBox: true }; },
    } as unknown as RouteContext);
    expect(json.mock.calls[0]?.[1]).toBe(403);
    expect(handoff.turnOn).not.toHaveBeenCalled();
  });

  it("and records an accepted risk only when it counted", async () => {
    const done = await ask("POST", owner, { on: true, acceptBotsOutsideBox: true }, { status: { key: true, ready: false, blocked: "box_not_checked", everyBotBoxed: false } });
    expect(done.audit.mock.calls[0]?.[2]).toMatchObject({ action: "owner-handoff.on" });
  });

  const refused: Array<[string, RequestAuth]> = [
    ["another admin", session({ email: "eve@example.test" })],
    ["the owner's script token", session({ email: "ada@example.test", token: true })],
    ["a session without the admin scope", session({ email: "ada@example.test" }, ["client"])],
    ["a local request without a session", { kind: "loopback", scopes: ["admin", "client"] }],
  ];
  for (const [who, auth] of refused) {
    it(`never ${who}`, async () => {
      const { status, handoff, audit } = await ask("POST", auth, { on: true, acceptBotsOutsideBox: true }, { admin: null });
      expect(status).toBe(403);
      expect(handoff.turnOn).not.toHaveBeenCalled();
      expect(audit).not.toHaveBeenCalled();
    });
  }

  it("only for the key that the person looked at", async () => {
    const status = { key: true, keyId: "now", ready: true, everyBotBoxed: false };
    const late = await ask("POST", owner, { on: true, acceptBotsOutsideBox: true, forKey: "before" }, { status });
    expect(late.status).toBe(409);
    expect(late.handoff.turnOn).not.toHaveBeenCalled();
    expect((await ask("POST", owner, { on: true, acceptBotsOutsideBox: true, forKey: "now" }, { status })).status).toBe(200);
  });

  it("shows the state only to a signed-in admin", async () => {
    expect((await ask("GET", owner)).status).toBe(200);
    for (const auth of [session({ email: "ada@example.test" }, ["client"]), { kind: "loopback", scopes: ["admin", "client"] } as RequestAuth]) expect((await ask("GET", auth)).status).toBe(403);
  });

  it("any signed-in admin may turn it off", async () => {
    const done = await ask("POST", session({ email: "eve@example.test" }), { on: false });
    expect(done.status).toBe(200);
    expect(done.handoff.turnOff).toHaveBeenCalled();
    expect(done.audit.mock.calls[0]?.[2]).toMatchObject({ action: "owner-handoff.off" });
  });

  it("refuses a body that does not say, and a server without a key", async () => {
    for (const body of [null, {}, { on: "true" }, { on: true, acceptBotsOutsideBox: 1 }, { on: true, forKey: 1 }]) expect((await ask("POST", owner, body)).status).toBe(400);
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

it("the signed route takes a POST with JSON only", async () => {
  const signed = vi.fn(), route = createOwnerHandoffSigned({ signed, status: () => ({ key: true }) as never });
  for (const [method, type, status] of [["GET", "application/json", 405], ["POST", "text/plain", 415]] as const) {
    const res = { setHeader: vi.fn(), writeHead: vi.fn(), end: vi.fn() };
    expect(await route({ req: { headers: { "content-type": type } } as never, res: res as never, path: "/api/cloud/pairing", method })).toBe(true);
    expect(res.writeHead.mock.calls[0]?.[0]).toBe(status);
  }
  expect(signed).not.toHaveBeenCalled();
});
