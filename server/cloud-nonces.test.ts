import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { cloudPairingSignature, createCloudPairing } from "./cloud-home.ts";
import { CLOUD_PAIRING_NONCE_MS, CLOUD_PAIRING_SKEW_S, cloudNonceFile, memoryCloudNonceLedger, openCloudNonceLedger, prepareCloudNonceLedger } from "./cloud-nonces.ts";
import { SessionRegistry } from "./sessions.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const directories: string[] = [];
afterEach(async () => { for (const directory of directories.splice(0)) await removeTempDir(directory); });
const directory = () => { const value = mkdtempSync(join(tmpdir(), "seira-cloud-nonces-")); directories.push(value); return value; };

const secret = "S".repeat(43);
const START = 1_800_000_000_000;
const team = { id: "team-1", name: "Acme" };
const member = { member: { email: "ben@acme.test", role: "member" } };

/** A Team Cloud's server as it starts: sessions and nonces read from its data directory. Another call is a restart. */
function boot(dataDir: string, clock: { now: number }, nonceFile = cloudNonceFile(dataDir)) {
  const sessions = new SessionRegistry({ file: join(dataDir, "sessions.json"), now: () => clock.now });
  const nonces = openCloudNonceLedger({ file: nonceFile, now: () => clock.now });
  const pairing = createCloudPairing({ secret, sessions, nonces: nonces.book("pairing"), team, now: () => clock.now });
  return { sessions, pairing };
}

let counter = 0;
/** The Admin's signed pairing request, as it goes over the wire. */
function signed(clock: { now: number }, claims: Record<string, unknown>, at = clock.now) {
  const body = JSON.stringify({ label: "Seira app (Team Cloud)", ttlSeconds: 300, team, ...claims });
  const timestamp = String(Math.floor(at / 1000)), nonce = `nonce-${String(++counter).padStart(12, "0")}`;
  return { timestamp, nonce, signature: `v1=${cloudPairingSignature(secret, timestamp, nonce, body)}`, body: Buffer.from(body), source: "203.0.113.9" };
}

it("refuses a pairing request again after a restart, and leaves every session, role and last-seen time as it was", () => {
  const dataDir = directory(), clock = { now: START };
  const first = boot(dataDir, clock);
  const asAdmin = signed(clock, { member: { email: "ada@acme.test", role: "admin" } });
  expect(first.pairing.handle(asAdmin).status).toBe(200);
  clock.now += 10_000;
  // Ada is a member now: her new pairing ends what the admin role gave her.
  const asMember = first.pairing.handle(signed(clock, { member: { email: "ada@acme.test", role: "member" } }));
  expect(first.sessions.exchange({ code: asMember.body.code as string, label: "", source: "198.51.100.4" })).toMatchObject({ ok: true, session: { teamRole: "member" } });

  clock.now += 20_000;
  const second = boot(dataDir, clock);
  const before = { file: readFileSync(join(dataDir, "sessions.json"), "utf8"), sessions: second.sessions.list(), pairings: second.sessions.openPairings() };
  expect(clock.now / 1000 - Number(asAdmin.timestamp)).toBeLessThan(CLOUD_PAIRING_SKEW_S);
  expect(second.pairing.handle(asAdmin)).toEqual({ status: 401, body: { error: "replayed_request" } });
  expect(second.sessions.openPairings()).toEqual(before.pairings);
  expect(second.sessions.list()).toEqual(before.sessions);
  expect(readFileSync(join(dataDir, "sessions.json"), "utf8")).toBe(before.file);

  // A home that kept its nonces in memory only would open a pairing for the same request: what this test guards.
  const forgetful = createCloudPairing({ secret, sessions: new SessionRegistry({ file: join(directory(), "sessions.json"), now: () => clock.now }), nonces: memoryCloudNonceLedger().book("pairing"), team, now: () => clock.now });
  expect(forgetful.handle(asAdmin).status).toBe(200);
});

it("writes a nonce to disk before the request acts", () => {
  const dataDir = directory(), clock = { now: START };
  const request = signed(clock, member);
  expect(boot(dataDir, clock).pairing.handle(request).status).toBe(200);
  expect(JSON.parse(readFileSync(cloudNonceFile(dataDir), "utf8"))).toEqual({ v: 1, acceptsFrom: 0, routes: { pairing: { [request.nonce]: START + CLOUD_PAIRING_NONCE_MS } } });
});

it("refuses a request, and opens nothing, while the record cannot be saved", () => {
  const root = directory(), dataDir = join(root, "data"), nonces = join(root, "nonces"), clock = { now: START };
  mkdirSync(dataDir);
  mkdirSync(nonces);
  const { sessions, pairing } = boot(dataDir, clock, join(nonces, "cloud-nonces.json"));
  // The record's folder turns into a file: every write fails, also for root.
  renameSync(nonces, join(root, "moved"));
  writeFileSync(nonces, "");
  const request = signed(clock, member);
  expect(pairing.handle(request)).toEqual({ status: 503, body: { error: "busy" } });
  expect(sessions.openPairings()).toEqual([]);
  // The refused nonce was not kept: once the disk takes the record again, the same request goes through once.
  rmSync(nonces);
  renameSync(join(root, "moved"), nonces);
  expect(pairing.handle(request).status).toBe(200);
  expect(pairing.handle(request)).toEqual({ status: 401, body: { error: "replayed_request" } });
});

it("waits out the skew after a start with an unreadable record, also across a restart inside the wait", () => {
  const dataDir = directory(), clock = { now: START };
  writeFileSync(cloudNonceFile(dataDir), "{ not json");
  expect(boot(dataDir, clock).pairing.handle(signed(clock, member))).toEqual({ status: 503, body: { error: "busy" } });
  clock.now += 60_000;
  const second = boot(dataDir, clock);
  expect(second.pairing.handle(signed(clock, member))).toEqual({ status: 503, body: { error: "busy" } });
  // Signed after the last moment a run before that start could have accepted it.
  expect(second.pairing.handle(signed(clock, member, START + CLOUD_PAIRING_SKEW_S * 1000)).status).toBe(200);
  clock.now = START + CLOUD_PAIRING_SKEW_S * 1000;
  expect(second.pairing.handle(signed(clock, member)).status).toBe(200);
});

it("a used volume without a record waits out the skew, and a new volume waits for nothing", () => {
  const used = directory(), fresh = directory(), clock = { now: START };
  prepareCloudNonceLedger(used, "existing", () => clock.now);
  prepareCloudNonceLedger(fresh, "new", () => clock.now);
  expect(existsSync(cloudNonceFile(fresh))).toBe(false);
  clock.now += 5_000;
  expect(boot(used, clock).pairing.handle(signed(clock, member))).toEqual({ status: 503, body: { error: "busy" } });
  expect(boot(fresh, clock).pairing.handle(signed(clock, member)).status).toBe(200);
  // A record that is already there is the server's own: preparing the volume again leaves it.
  const kept = readFileSync(cloudNonceFile(fresh), "utf8");
  prepareCloudNonceLedger(fresh, "existing", () => clock.now);
  expect(readFileSync(cloudNonceFile(fresh), "utf8")).toBe(kept);
});

it("forgets a nonce once no request that carries it can pass the clock check", () => {
  const dataDir = directory(), clock = { now: START };
  expect(boot(dataDir, clock).pairing.handle(signed(clock, member)).status).toBe(200);
  clock.now += CLOUD_PAIRING_NONCE_MS + 1;
  boot(dataDir, clock);
  expect(JSON.parse(readFileSync(cloudNonceFile(dataDir), "utf8")).routes).toEqual({});
});

it("keeps each route's nonces apart", () => {
  const ledger = memoryCloudNonceLedger();
  const use = { nonce: "nonce-000000000001", timestamp: START / 1000, at: START };
  expect(ledger.book("health").use(use)).toBe("ok");
  expect(ledger.book("pairing").use(use)).toBe("ok");
  expect(ledger.book("health").use(use)).toBe("replayed");
});
