import { describe, expect, it, vi } from "vitest";

import type { EstateTargetChoice } from "../pages/estate-target.ts";
import { requiredScope, type RequestAuth, serviceAllowed } from "../request-auth.ts";
import { createEstateTargetRoutes, ESTATE_TARGET_PATH } from "./estate-target.ts";
import { PASS, type RouteContext } from "./table.ts";

const session = (scopes: string[], extra: object = {}) => ({ kind: "session", via: "bearer", scopes, session: { id: "s1", scopes, ...extra } }) as unknown as RequestAuth;
const admin = session(["admin", "client"]);

async function ask(method: string, auth: RequestAuth, body?: unknown, options: { works?: boolean; there?: boolean; before?: string } = {}) {
  const target = { status: vi.fn(() => ({ target: "server" })), chosen: vi.fn(() => options.before ?? null), choose: vi.fn(() => options.works ?? true) };
  const audit = vi.fn(), json = vi.fn();
  const out = await createEstateTargetRoutes({ target: options.there === false ? null : target as unknown as EstateTargetChoice, audit })({
    req: {}, res: { setHeader: vi.fn() }, url: new URL("http://x"), path: ESTATE_TARGET_PATH, method, auth, json, readBody: vi.fn(async () => body),
  } as unknown as RouteContext);
  return { out, target, audit, status: json.mock.calls[0]?.[1] as number | undefined };
}

describe("who may choose where new Estates go", () => {
  it.each([
    ["a member or guest", session(["client"])],
    ["an admin's script token", session(["admin", "client"], { token: true })],
    ["a local request without a session", { kind: "loopback", scopes: ["admin", "client"] } as RequestAuth],
  ])("refuses %s", async (_who, auth) => {
    for (const method of ["GET", "PUT"]) {
      const { status, target, audit } = await ask(method, auth, { target: "server" });
      expect(status).toBe(403);
      for (const call of [...Object.values(target), audit]) expect(call).not.toHaveBeenCalled();
    }
  });

  it("is admin-only at the gate too", () => {
    for (const method of ["GET", "PUT"]) {
      expect(requiredScope(method, ESTATE_TARGET_PATH)).toBe("admin");
      expect(serviceAllowed(method, ESTATE_TARGET_PATH)).toBe(false);
    }
  });

  it("records a change by an admin, and not the same choice again", async () => {
    const changed = await ask("PUT", admin, { target: "link" });
    expect(changed.status).toBe(200);
    expect(changed.audit.mock.calls[0]?.[2]).toMatchObject({ action: "estates.target" });
    expect((await ask("PUT", admin, { target: "link" }, { before: "link" })).audit).not.toHaveBeenCalled();
    expect((await ask("GET", admin)).status).toBe(200);
  });

  it("refuses a way that doesn't work now, and anything that is not a way", async () => {
    const down = await ask("PUT", admin, { target: "link" }, { works: false });
    expect(down.status).toBe(409);
    expect(down.audit).not.toHaveBeenCalled();
    for (const body of [null, {}, { target: "elsewhere" }, { target: "link", more: 1 }]) {
      const { status, target } = await ask("PUT", admin, body);
      expect(status).toBe(400);
      expect(target.choose).not.toHaveBeenCalled();
    }
  });

  it("is not there on a server that is not self-hosted", async () => {
    expect((await ask("GET", admin, undefined, { there: false })).out).toBe(PASS);
  });
});
