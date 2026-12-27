import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createPeopleLimit } from "../people-limit.ts";
import { TEAM_KEY_ENV } from "../plan-key.ts";
import type { PublicSession } from "../sessions.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { DAY, planKeyPair } from "../testing/plan-keys.ts";
import { createPeopleSummaryRoutes, type PeopleSummaryRouteDeps } from "./people-summary.ts";
import { PASS, type RouteContext } from "./table.ts";

const pair = planKeyPair();
const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await removeTempDir(dir); });

const session = (id: string, email: string | undefined, lastSeenAt: number, admin = false): PublicSession => ({
  id, label: `${id} laptop`, scopes: admin ? ["admin", "client"] : ["client"], createdAt: 1, lastSeenAt, expiresAt: Date.now() + DAY, person: "Someone", ...(email ? { email } : {}),
});
const SESSIONS = [
  session("s1", "Boss@corp.test", 2_000, true),
  session("s2", "boss@corp.test", 7_000, true),
  session("s3", "joiner@team.test", 5_000),
  session("s4", undefined, 9_000, true),
];
const LISTS = { admins: ["Boss@corp.test"], members: ["pat@corp.test", "@team.test"] };

function fixture(over: Partial<PeopleSummaryRouteDeps> = {}, { applies = true, env = {} as NodeJS.ProcessEnv } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "seira-people-summary-"));
  dirs.push(dataDir);
  const limit = createPeopleLimit({
    dataDir, env, publicKeys: [pair.publicKey], lists: () => ({ admins: ["boss@corp.test"], members: LISTS.members }),
    sessions: () => SESSIONS, revoke: () => {}, applies, enterpriseUnlimited: () => false,
  });
  const route = createPeopleSummaryRoutes({
    place: () => ({ desktop: false, sharing: false, cloud: null }), portal: () => false, lists: () => LISTS, sessions: () => SESSIONS, plan: () => limit.status(), ...over,
  });
  return async (method = "GET", path = "/api/people/summary") => {
    const out: { status?: number; body?: unknown } = {};
    const answered = await route({ path, method, json: (_res: unknown, status: number, body: unknown) => { Object.assign(out, { status, body }); } } as unknown as RouteContext);
    return answered === PASS ? PASS : out;
  };
}

describe("who can sign in, for an admin's phone", () => {
  it("holds exactly the allowed fields for an admin, a member, an @domain entry and a person who joined through it", async () => {
    expect(await fixture()()).toEqual({
      status: 200,
      body: {
        state: "listed",
        people: [
          { entry: "boss@corp.test", role: "admin", lastSeenAt: 7_000, devices: 2 },
          { entry: "pat@corp.test", role: "member", lastSeenAt: null, devices: 0 },
          { entry: "@team.test", role: "member", lastSeenAt: null, devices: 0 },
          { entry: "joiner@team.test", role: "member", lastSeenAt: 5_000, devices: 1, via: "@team.test" },
        ],
        places: { used: 2, limit: 5 },
      },
    });
  });

  it("says that Premium has no limit, and nothing about its key", async () => {
    const now = Date.now();
    const reply = await fixture({}, { env: { [TEAM_KEY_ENV]: pair.mint({ customer: "Acme", issuedAt: now, expiresAt: now + 90 * DAY }) } })();
    expect(reply).toMatchObject({ body: { places: { used: 2, limit: null } } });
    expect(JSON.stringify(reply)).not.toContain("Acme");
  });

  it("names nobody on a computer that is not shared, and reads nothing for it", async () => {
    const read = vi.fn();
    const place = (sharing: boolean) => () => ({ desktop: true, sharing, cloud: null });
    expect(await fixture({ place: place(false), lists: read, sessions: read, plan: read })()).toEqual({ status: 200, body: { state: "notShared", people: [] } });
    expect(read).not.toHaveBeenCalled();
    expect(await fixture({ place: place(true) })()).toMatchObject({ body: { state: "listed", people: [{ entry: "boss@corp.test" }, {}, {}, {}] } });
  });

  it("names nobody on a Cloud", async () => {
    for (const [cloud, state] of [["personal", "myCloud"], ["team", "teamCloud"]] as const) {
      expect(await fixture({ place: () => ({ desktop: false, sharing: false, cloud }) })()).toEqual({ status: 200, body: { state, people: [] } });
    }
  });

  it("shows who signed in where the organization's Admin keeps the list, without places", async () => {
    expect(await fixture({ portal: () => true }, { applies: false })()).toEqual({
      status: 200,
      body: {
        state: "managedElsewhere",
        people: [
          { entry: "boss@corp.test", role: "admin", lastSeenAt: 7_000, devices: 2 },
          { entry: "joiner@team.test", role: "member", lastSeenAt: 5_000, devices: 1 },
        ],
      },
    });
  });

  it("answers its own list where no plan applies, without places", async () => {
    const reply = await fixture({}, { applies: false })() as { body: { people: unknown[] } };
    expect(reply.body.people).toHaveLength(3);
    expect(reply.body).not.toHaveProperty("places");
  });

  it("answers only its own GET", async () => {
    const call = fixture();
    for (const [method, path] of [["POST", "/api/people/summary"], ["GET", "/api/people/plan"], ["GET", "/api/people/summary/x"]]) expect(await call(method, path)).toBe(PASS);
  });
});
