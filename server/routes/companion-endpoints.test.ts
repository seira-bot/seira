import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { RequestAuth } from "../request-auth.ts";
import { SessionRegistry, type PairingDevice, type Scope } from "../sessions.ts";
import { createCompanionEndpointRoutes } from "./companion-endpoints.ts";
import { PASS, type RouteContext } from "./table.ts";

const ADMIN: Scope[] = ["admin", "client"];
let dir: string;
let sessions: SessionRegistry;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seira-paired-phones-"));
  sessions = new SessionRegistry({ file: join(dir, "sessions.json") });
});
afterEach(() => {
  sessions.close();
  rmSync(dir, { recursive: true, force: true });
});

function pair(label: string, scopes: Scope[], device: PairingDevice = "phone") {
  const opened = sessions.openPairing({ scopes, device });
  const paired = sessions.exchange({ code: opened.code, label, source: "test" });
  if (!paired.ok) throw new Error("not paired");
  return sessions.authenticate(paired.token)!;
}
const as = (session: ReturnType<typeof pair>, via: "bearer" | "cookie" = "bearer"): RequestAuth => ({ kind: "session", via, session, scopes: session.scopes });

async function ask(auth: RequestAuth, method = "GET", path = "/api/companion/devices") {
  let answer: { status: number; body: unknown } | undefined;
  const route = createCompanionEndpointRoutes({ snapshot: () => ({ serverName: "Box", endpoints: [] }), sessions });
  const out = await route({ req: { headers: {} }, res: {}, path, method, auth, json: (_res: unknown, status: number, body: unknown) => { answer = { status, body }; } } as unknown as RouteContext);
  return out === PASS ? PASS : answer;
}

describe("the paired phones a phone may read from the server it is paired with", () => {
  it("gives an admin's phone every phone with exactly the allowed fields, and no browser or computer", async () => {
    const mine = pair("My phone", ADMIN);
    const other = pair("Lobby phone", ["client"]);
    pair("Laptop", ADMIN, "computer");
    const entry = (session: typeof mine, you: boolean) => ({ name: session.label, pairedAt: session.createdAt, lastSeenAt: session.lastSeenAt, you });
    const answer = await ask(as(mine));
    expect(answer).toStrictEqual({ status: 200, body: { devices: [entry(mine, true), entry(other, false)] } });
    for (const secret of [mine.id, other.id, mine.tokenHash, other.tokenHash]) expect(JSON.stringify(answer)).not.toContain(secret);
  });

  it("gives a phone without the admin scope only itself", async () => {
    pair("Owner's phone", ADMIN);
    const mine = pair("Lobby phone", ["client"]);
    pair("Another phone", ["client"]);
    expect(await ask(as(mine))).toStrictEqual({ status: 200, body: { devices: [{ name: "Lobby phone", pairedAt: mine.createdAt, lastSeenAt: mine.lastSeenAt, you: true }] } });
  });

  it("answers no browser, computer or local caller, and takes no change", async () => {
    const phone = pair("Phone", ADMIN);
    for (const auth of [as(phone, "cookie"), as(pair("Laptop", ADMIN, "computer")), { kind: "loopback", scopes: ADMIN } as RequestAuth, { kind: "loopback", scopes: ADMIN, companionDevice: "phone-1" } as RequestAuth]) {
      expect(await ask(auth)).toEqual({ status: 404, body: { error: "no route: GET /api/companion/devices" } });
    }
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) expect(await ask(as(phone), method)).toMatchObject({ status: 405 });
    expect(await ask(as(phone), "GET", "/api/companion/devices/d1")).toBe(PASS);
  });

  it("leaves out a phone whose pairing was removed, and answers it nothing", async () => {
    const mine = pair("My phone", ADMIN);
    const lost = pair("Lost phone", ADMIN);
    sessions.revoke(lost.id);
    expect(await ask(as(mine))).toMatchObject({ body: { devices: [{ name: "My phone" }] } });
    expect(await ask(as(lost)), "a request that was let in before the removal").toMatchObject({ status: 401 });
  });
});
