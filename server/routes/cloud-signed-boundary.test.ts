// The HTTP boundary of the signed routes, through the real shared clock store and the real verifiers. No spies: each
// test judges a request by its status and by what the route's operation did. The clocks are synthetic.
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CLOUD_HEALTH_PATH, CLOUD_PAIRING_PATH, cloudRequestSignature, createCloudSignedClockStore } from "../cloud-home.ts";
import { CLOUD_POWER_PATH, CLOUD_POWER_SLEEP_PATH } from "../cloud-power.ts";
import { CLOUD_SIGNED_HEADERS } from "../cloud-signed-headers.ts";
import { CLOUD_TEAM_ADMIN_PATH } from "../cloud-team-admin.ts";
import { CLOUD_TEAM_POLICY_CHANGED_PATH } from "../cloud-team-policy.ts";
import { CLOUD_BOX_PATH, CLOUD_PLAN_PATH, CLOUD_TEAM_MEMBER_LEFT_PATH, createCloudSignedRoutes } from "./cloud-signed.ts";

const BOOT = 1_800_000_000_000;

/** Every signed route that createCloudSignedRoutes wires (routes/cloud-signed.ts), with the request that reaches its operation. */
const SIGNED_ROUTES = [
  { name: "pairing", path: CLOUD_PAIRING_PATH, method: "POST", body: JSON.stringify({ member: { email: "member@example.com", role: "member" } }) },
  { name: "health", path: CLOUD_HEALTH_PATH, method: "GET", body: "" },
  { name: "power read", path: CLOUD_POWER_PATH, method: "GET", body: "" },
  { name: "power sleep", path: CLOUD_POWER_SLEEP_PATH, method: "POST", body: "{}" },
  { name: "box", path: CLOUD_BOX_PATH, method: "GET", body: "" },
  { name: "team admin", path: CLOUD_TEAM_ADMIN_PATH, method: "GET", body: "" },
  { name: "member left", path: CLOUD_TEAM_MEMBER_LEFT_PATH, method: "POST", body: JSON.stringify({ email: "member@example.com" }) },
  { name: "plan", path: CLOUD_PLAN_PATH, method: "POST", body: JSON.stringify({ v: 1, cancelled: true }) },
  { name: "policy changed", path: CLOUD_TEAM_POLICY_CHANGED_PATH, method: "POST", body: "{}" },
] as const;

/**
 * `keyed` gives the store the key fingerprint that production passes, so it writes an init marker.
 * `full` wires every signed route to an operation that only records its name in `effects`; without it, only plan is wired.
 */
function fixture({ keyed = false, full = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "signed-boundary-"));
  const file = join(dir, "cloud-signed-clock.json");
  const secret = randomBytes(32).toString("base64url");
  const clocks = { wall: BOOT, mono: 0 };
  const advance = (ms: number) => { clocks.wall += ms; clocks.mono += ms; };
  const keyFingerprint = createHash("sha256").update(`seira-cloud-signed-clock-key-v1\n${secret}`).digest("base64url");
  const cancelled: boolean[] = [];
  const effects: string[] = [];
  /** A server start: a new store and new verifiers over the same data directory. */
  const start = () => {
    const clockStore = createCloudSignedClockStore({ dir, now: () => clocks.wall, monoNow: () => clocks.mono, startedAt: clocks.wall, startedMono: clocks.mono, ...(keyed ? { keyFingerprint } : {}) });
    return createCloudSignedRoutes({
      secret, clockStore, now: () => clocks.wall, monoNow: () => clocks.mono, startedAt: clocks.wall, startedMono: clocks.mono,
      sessions: full ? {
        openPairing: () => { effects.push("pairing"); return { code: "ABCD2345", credential: "credential-fixture", expiresAt: 1 }; },
        revokeMember: () => 0, attemptAllowed: () => ({ ok: true }), noteFailure: () => {}, clearFailures: () => {},
      } as unknown as Parameters<typeof createCloudSignedRoutes>[0]["sessions"] : {} as Parameters<typeof createCloudSignedRoutes>[0]["sessions"],
      health: full ? { report: () => { effects.push("health"); return {}; } } as unknown as Parameters<typeof createCloudSignedRoutes>[0]["health"] : {} as Parameters<typeof createCloudSignedRoutes>[0]["health"],
      plan: (value) => { cancelled.push(value); if (full) effects.push("plan"); },
      ...(full ? {
        team: { id: "team-fixture", name: "Team fixture" },
        power: () => ({
          report: () => { effects.push("power read"); return {}; },
          prepareSleep: () => { effects.push("power sleep"); return { ok: true as const, nextDueAt: null }; },
        } as unknown as ReturnType<NonNullable<Parameters<typeof createCloudSignedRoutes>[0]["power"]>>),
        box: () => { effects.push("box"); return undefined as unknown as ReturnType<NonNullable<Parameters<typeof createCloudSignedRoutes>[0]["box"]>>; },
        teamAdmin: { summary: async () => { effects.push("team admin"); return {} as Awaited<ReturnType<NonNullable<NonNullable<Parameters<typeof createCloudSignedRoutes>[0]["teamAdmin"]>["summary"]>>>; } },
        memberLeft: async () => { effects.push("member left"); return {}; },
        policyChanged: () => { effects.push("policy changed"); },
      } : {}),
    });
  };
  let handle = start();
  const restart = () => { handle = start(); };
  let counter = 0;
  type Signed = { path: string; method: string; headers: Record<string, string>; body: string };
  /** A request signed at `second` (whole seconds), with a fresh nonce unless one is given. */
  const sign = (path: string, second: number, nonce = `nonce-${String(++counter).padStart(12, "0")}`): Signed => {
    const route = SIGNED_ROUTES.find((candidate) => candidate.path === path);
    const method = route?.method ?? "GET";
    const body = route?.body ?? "";
    return { path, method, body, headers: { "content-type": "application/json", [CLOUD_SIGNED_HEADERS.timestamp]: String(second), [CLOUD_SIGNED_HEADERS.nonce]: nonce,
      [CLOUD_SIGNED_HEADERS.signature]: `v1=${cloudRequestSignature(secret, String(second), nonce, method, path, body)}` } };
  };
  const send = async (request: Signed) => {
    const req = Object.assign(new PassThrough(), { method: request.method, url: request.path, headers: request.headers, socket: { remoteAddress: "127.0.0.1" } }) as unknown as IncomingMessage;
    let status = 0, text = "";
    const res = { setHeader() {}, writeHead(code: number) { status = code; }, end(data: string) { text = data; } } as unknown as ServerResponse;
    const url = new URL(request.path, "http://localhost");
    const answered = handle({ req, res, url, path: url.pathname, method: request.method });
    (req as unknown as PassThrough).end(request.body);
    await answered;
    return { status, body: text ? JSON.parse(text) as Record<string, unknown> : null };
  };
  const now = () => Math.floor(clocks.wall / 1000);
  const highWater = () => (JSON.parse(readFileSync(file, "utf8")) as { highWaterMs: number }).highWaterMs;
  return { dir, file, clocks, advance, restart, sign, send, now, cancelled, effects, highWater, done: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("signed routes at the HTTP boundary", () => {
  let f: ReturnType<typeof fixture>;
  beforeEach(() => { vi.spyOn(console, "warn").mockImplementation(() => {}); f = fixture(); });
  afterEach(() => { f.done(); vi.restoreAllMocks(); });

  it("answers 503 to the first request after a clock break without running the operation, then recovers", async () => {
    const accepted = f.sign(CLOUD_PLAN_PATH, f.now());
    expect((await f.send(accepted)).status).toBe(200);
    expect(f.cancelled).toEqual([true]);
    // A suspend: the wall clock moves on and the monotonic clock does not.
    f.clocks.wall += 120_000;
    const first = await f.send(f.sign(CLOUD_PLAN_PATH, f.now()));
    expect(first).toEqual({ status: 503, body: { error: "busy" } });
    expect(f.cancelled).toEqual([true]);
    expect((await f.send(f.sign(CLOUD_BOX_PATH, f.now()))).status).toBe(200);
    expect((await f.send(f.sign(CLOUD_PLAN_PATH, f.now()))).status).toBe(200);
    expect(f.cancelled).toEqual([true, true]);
    // The request that was accepted before the break is refused when it is sent again.
    expect(await f.send(accepted)).toEqual({ status: 401, body: { error: "stale_request" } });
    expect(f.cancelled).toEqual([true, true]);
    expect(f.highWater()).toBe(f.now() * 1000);
  });

  it("accepts each request once across two routes that share the store, sent back to back", async () => {
    const start = f.now();
    const sent: number[] = [];
    for (let i = 0; i < 6; i++) {
      const path = i % 2 === 0 ? CLOUD_PLAN_PATH : CLOUD_BOX_PATH;
      const request = f.sign(path, start + i);
      f.advance(1000);
      expect((await f.send(request)).status).toBe(200);
      sent.push(start + i);
      // The same nonce sent again to the same route is refused.
      expect(await f.send(request)).toEqual({ status: 401, body: { error: "replayed_request" } });
      expect(f.highWater()).toBe(Math.max(...sent) * 1000);
    }
    expect(f.cancelled).toEqual([true, true, true]);
    const before = f.highWater();
    // An older timestamp inside the window is accepted on the other route and does not lower the stored value.
    expect((await f.send(f.sign(CLOUD_BOX_PATH, start))).status).toBe(200);
    expect(f.highWater()).toBe(before);
  });

  it("accepts each request once across two routes when they are sent at the same time", async () => {
    const start = f.now();
    const requests = Array.from({ length: 12 }, (_, i) => f.sign(i % 2 === 0 ? CLOUD_PLAN_PATH : CLOUD_BOX_PATH, start + (i * 7) % 5));
    const results = await Promise.all(requests.map((request) => f.send(request)));
    expect(results.map((result) => result.status)).toEqual(requests.map(() => 200));
    expect(f.cancelled).toHaveLength(6);
    const max = Math.max(...requests.map((request) => Number(request.headers[CLOUD_SIGNED_HEADERS.timestamp])));
    expect(f.highWater()).toBe(max * 1000);
    // The same signed request sent twice at the same time to the same route runs once.
    for (const path of [CLOUD_PLAN_PATH, CLOUD_BOX_PATH]) {
      const twin = f.sign(path, start + 1);
      const pair = await Promise.all([f.send(twin), f.send(twin)]);
      expect(pair.map((result) => result.status).sort()).toEqual([200, 401]);
      expect(pair.find((result) => result.status === 401)?.body).toEqual({ error: "replayed_request" });
    }
    expect(f.cancelled).toHaveLength(7);
    expect(f.highWater()).toBe(max * 1000);
  });

  it("accepts the same nonce on a different route, because each route keeps its own nonces", async () => {
    const nonce = "shared-nonce-0001";
    expect((await f.send(f.sign(CLOUD_PLAN_PATH, f.now(), nonce))).status).toBe(200);
    expect((await f.send(f.sign(CLOUD_BOX_PATH, f.now(), nonce))).status).toBe(200);
    expect((await f.send(f.sign(CLOUD_PLAN_PATH, f.now(), nonce))).status).toBe(401);
    expect(f.cancelled).toEqual([true]);
  });

  describe("a clock record that is lost on a home that had one", () => {
    // The route that sets the record up is the route under test, so each case is judged on its own wiring.
    it.each(SIGNED_ROUTES)("answers 503 on the $name route and does not run its operation, however late the request comes", async ({ name, path }) => {
      const k = fixture({ keyed: true, full: true });
      try {
        // Control: with a healthy record the same request reaches the operation, so a refusal below is not a fixture fault.
        expect((await k.send(k.sign(path, k.now()))).status).toBe(200);
        expect(k.effects).toEqual([name]);
        rmSync(k.file);
        k.advance(60_000);
        k.restart();
        for (const hours of [0, 1, 24, 24 * 365]) {
          k.advance(hours * 3_600_000);
          expect(await k.send(k.sign(path, k.now()))).toEqual({ status: 503, body: { error: "busy" } });
        }
        expect(k.effects).toEqual([name]);
        expect(() => readFileSync(k.file)).toThrow();
      } finally { k.done(); }
    });

    it("answers 503 on all signed routes with one lost record, and none of their operations runs", async () => {
      const k = fixture({ keyed: true, full: true });
      try {
        expect((await k.send(k.sign(CLOUD_BOX_PATH, k.now()))).status).toBe(200);
        k.effects.length = 0;
        rmSync(k.file);
        k.advance(60_000);
        k.restart();
        for (const { path } of SIGNED_ROUTES) {
          expect(await k.send(k.sign(path, k.now()))).toEqual({ status: 503, body: { error: "busy" } });
        }
        expect(k.effects).toEqual([]);
        expect(() => readFileSync(k.file)).toThrow();
      } finally { k.done(); }
    });
  });
});
