import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as AtomicModule from "./atomic.ts";
import { cloudRequestSignature, cloudSignedHomeWasSetUp, cloudSignedKeyFingerprint, createCloudRequestVerifier, createCloudSignedClockStore } from "./cloud-home.ts";

// Passes every write through, except the init marker's while a test asks for that write to fail.
const markerWrite = vi.hoisted(() => ({ fails: false }));
vi.mock("./atomic.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof AtomicModule>();
  return { ...actual, writeFileAtomic: (path: string, ...rest: [string | Uint8Array, AtomicModule.AtomicWriteOptions?]) => {
    if (markerWrite.fails && path.endsWith("cloud-signed-clock.init")) throw new Error("fixture: the marker cannot be written");
    return actual.writeFileAtomic(path, ...rest);
  } };
});

describe("persistent clock bounds", () => {
  let dir: string, file: string;
  let wall: number, mono: number;
  const boot = 1_000_000;
  const store = () => createCloudSignedClockStore({ dir, now: () => wall, monoNow: () => mono, startedAt: wall, startedMono: mono });
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "signed-clock-"));
    file = join(dir, "cloud-signed-clock.json");
    wall = boot;
    mono = 0;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const read = () => JSON.parse(readFileSync(file, "utf8"));
  // A state file as an earlier boot left it. Its mtime is set on the fixture's own clock, not the real one.
  const markerFile = (name: string, mtimeMs = boot - 60_000) => {
    writeFileSync(join(dir, name), "fixture");
    utimesSync(join(dir, name), mtimeMs / 1000, mtimeMs / 1000);
  };
  const advance = (ms: number) => { wall += ms; mono += ms; };
  const verifier = (clockStore: ReturnType<typeof store>) => createCloudRequestVerifier({
    secret: "fixture", clockStore, now: () => wall, monoNow: () => mono,
  });
  function input(n: number, timestamp = String(wall / 1000), target = "/fixture") {
    const nonce = `nonce-${String(n).padStart(12, "0")}`;
    const method = "GET", body = "";
    return { timestamp, nonce, method, target, body, signature: `v1=${cloudRequestSignature("fixture", timestamp, nonce, method, target, body)}` };
  }

  // The production path: a verifier with the shared store, and a verifier that keeps its own anchors.
  describe.each([["with the shared store", true], ["without the store", false]] as const)("the clock window, %s", (_name, shared) => {
    const make = () => shared ? verifier(store()) : createCloudRequestVerifier({ secret: "fixture", now: () => wall, monoNow: () => mono, startedAt: wall, startedMono: mono });
    const whole = () => String(Math.floor(wall / 1000));
    const busy = { ok: false, status: 503, error: "busy" };
    const stale = { ok: false, status: 401, error: "stale_request" };
    beforeEach(() => { vi.spyOn(console, "warn").mockImplementation(() => {}); });
    afterEach(() => vi.restoreAllMocks());

    it("applies the permitted clock difference on first start", () => {
      const requests = make();
      expect(requests.verify(input(1, "1000"))).toEqual({ ok: true });
      advance(31_000);
      expect(requests.verify(input(2, "1031"))).toEqual({ ok: true });
      advance(569_000);
      expect(requests.verify(input(3, "1600"))).toEqual({ ok: true });
      expect(requests.verify(input(4, "1300"))).toEqual({ ok: true });
      expect(requests.verify(input(5, "1299"))).toEqual(stale);
      expect(requests.verify(input(6, "1630"))).toEqual({ ok: true });
      expect(requests.verify(input(7, "1631"))).toEqual(stale);
    });

    it("accepts a monotonic clock that runs 5 s ahead of the wall clock", () => {
      const requests = make();
      wall += 60_000; mono += 65_000;
      expect(requests.verify(input(1, whole()))).toEqual({ ok: true });
    });

    it("refuses one request when the monotonic clock runs more than 5 s ahead, then judges the next on new anchors", () => {
      const requests = make();
      wall += 60_000; mono += 65_001;
      expect(requests.verify(input(1, whole()))).toEqual(busy);
      expect(requests.verify(input(2, whole()))).toEqual({ ok: true });
    });

    it("accepts ordinary clock drift", () => {
      const requests = make();
      wall += 60_100; mono += 60_000;
      expect(requests.verify(input(1, whole()))).toEqual({ ok: true });
    });

    it("refuses one request after a forward clock step of more than 5 s, then judges the next on new anchors", () => {
      const requests = make();
      wall += 65_001; mono += 60_000;
      expect(requests.verify(input(1, whole()))).toEqual(busy);
      expect(requests.verify(input(2, whole()))).toEqual({ ok: true });
    });
  });

  it.each(["environment-id", "sessions.json", "sessions.json.open"])("an upgraded home (%s, no clock file) is busy for the whole migration window and then accepts", (marker) => {
    markerFile(marker);
    const requests = verifier(store());
    const bound = boot + 30_000;
    expect(read()).toEqual({ v: 1, highWaterMs: bound, migrationUntilMs: bound });
    const busy = { ok: false, status: 503, error: "busy" };
    expect(requests.verify(input(1))).toEqual(busy);
    advance(15_000);
    expect(requests.verify(input(2))).toEqual(busy);
    advance(15_000);
    // The window ends when the wall clock passes the bound, not when it reaches it.
    expect(wall).toBe(bound);
    expect(requests.verify(input(3))).toEqual(busy);
    advance(1000);
    expect(requests.verify(input(4))).toEqual({ ok: true });
    expect(read()).toEqual({ v: 1, highWaterMs: bound + 1000 });
  });

  it("accepts a timestamp on first boot and creates a private file first", () => {
    const clock = store();
    expect(read()).toEqual({ v: 1, highWaterMs: 0 });
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(verifier(clock).verify(input(1))).toEqual({ ok: true });
    expect(read()).toEqual({ v: 1, highWaterMs: boot });
  });

  it("does not accept requests if the initial record cannot be created", () => {
    const clock = createCloudSignedClockStore({ dir: join(dir, "missing"), now: () => wall, monoNow: () => mono, startedAt: wall, startedMono: mono });
    const requests = verifier(clock);
    expect(requests.verify(input(1))).toEqual({ ok: false, status: 503, error: "busy" });
    expect(requests.nonceCount).toBe(0);
  });

  it("accepts a fresh timestamp immediately after restart and refuses the previous bound", () => {
    writeFileSync(file, JSON.stringify({ v: 1, highWaterMs: boot - 1000 }));
    const clock = store();
    expect(clock.refusal(boot / 1000 - 1)).toBe("stale_request");
    expect(clock.refusal(boot / 1000 - 2)).toBe("stale_request");
    expect(verifier(clock).verify(input(1))).toEqual({ ok: true });
    expect(read().highWaterMs).toBe(boot);
  });

  it("fails closed when the clock rolls back at boot", () => {
    writeFileSync(file, JSON.stringify({ v: 1, highWaterMs: boot + 31_000 }));
    const clock = store();
    expect(clock.refusal(1000)).toBe("busy");
    expect(read().highWaterMs).toBe(boot + 31_000);
  });

  it.each(["{", '{"v":2,"highWaterMs":1000000}', '{"v":1,"highWaterMs":-1}', '{"v":1,"highWaterMs":1000000,"migrationUntilMs":1}'])("fails closed on an invalid record", (record) => {
    writeFileSync(file, record);
    const clock = store();
    expect(clock.refusal(1000)).toBe("busy");
    expect(readFileSync(file, "utf8")).toBe(record);
  });

  it("fails closed when the clock record cannot be read", () => {
    mkdirSync(file);
    expect(store().refusal(1000)).toBe("busy");
  });

  it("does not record a nonce until the timestamp write succeeds", () => {
    const clock = store(), requests = verifier(clock);
    rmSync(file);
    mkdirSync(file);
    const request = input(1);
    expect(requests.verify(request)).toEqual({ ok: false, status: 503, error: "busy" });
    expect(requests.nonceCount).toBe(0);
    rmSync(file, { recursive: true });
    expect(requests.verify(request)).toEqual({ ok: true });
    expect(read().highWaterMs).toBe(boot);
    expect(requests.nonceCount).toBe(1);
  });

  it.each(["environment-id", "sessions.json", "sessions.json.open"])("uses a conservative initial bound when %s exists", (marker) => {
    expect(cloudSignedHomeWasSetUp(dir)).toBe(false);
    markerFile(marker);
    expect(cloudSignedHomeWasSetUp(dir)).toBe(true);
    const clock = store();
    const bound = boot + 30_000;
    expect(read()).toEqual({ v: 1, highWaterMs: bound, migrationUntilMs: bound });
    expect(clock.refusal(1000)).toBe("busy");
    advance(10_000);
    const restarted = store();
    expect(restarted.refusal(1010)).toBe("busy");
    advance(21_000);
    expect(restarted.refusal(1030)).toBe("stale_request");
    expect(verifier(restarted).verify(input(1))).toEqual({ ok: true });
    expect(read()).toEqual({ v: 1, highWaterMs: bound + 1000 });
  });

  it("detects a lost clock file after setup", () => {
    const wasSetUp = cloudSignedHomeWasSetUp(dir);
    markerFile("environment-id");
    const first = createCloudSignedClockStore({ dir, wasSetUp, now: () => wall, monoNow: () => mono, startedAt: wall, startedMono: mono });
    expect(verifier(first).verify(input(1))).toEqual({ ok: true });
    rmSync(file);
    const next = store();
    expect(next.refusal(1000)).toBe("busy");
    advance(31_000);
    expect(verifier(next).verify(input(2))).toEqual({ ok: true });
  });

  it("does not decrease the durable value for an out-of-order timestamp", () => {
    const clock = store(), requests = verifier(clock);
    advance(2000);
    expect(requests.verify(input(1))).toEqual({ ok: true });
    const record = readFileSync(file, "utf8");
    expect(requests.verify(input(2, "1001"))).toEqual({ ok: true });
    expect(readFileSync(file, "utf8")).toBe(record);
  });

  it("logs a clock discontinuity only once and does not persist it", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const clock = store();
      const record = readFileSync(file, "utf8");
      wall += 80_000; mono += 60_000;
      expect(clock.refusal(1080)).toBe("busy");
      // The break moved the anchors, so the next request is judged again as after a restart.
      expect(clock.refusal(1080)).toBeNull();
      wall += 40_000;
      expect(clock.refusal(1120)).toBe("busy");
      expect(readFileSync(file, "utf8")).toBe(record);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally { warn.mockRestore(); }
  });

  describe("after a suspend or a clock step", () => {
    let warn: ReturnType<typeof vi.spyOn>;
    beforeEach(() => { warn = vi.spyOn(console, "warn").mockImplementation(() => {}); });
    afterEach(() => warn.mockRestore());

    it("refuses one request after a suspend and then accepts a fresh one", () => {
      const clock = store(), requests = verifier(clock);
      advance(1000);
      expect(requests.verify(input(1))).toEqual({ ok: true });
      // The process sleeps for 60 s: the wall clock moves on, the monotonic clock does not.
      wall += 60_000;
      expect(requests.verify(input(2))).toEqual({ ok: false, status: 503, error: "busy" });
      expect(requests.nonceCount).toBe(1);
      expect(read().highWaterMs).toBe(boot + 1000);
      expect(requests.verify(input(3))).toEqual({ ok: true });
      expect(read().highWaterMs).toBe(wall);
      // A request that was signed before the sleep stays refused: its nonce and its timestamp are both used.
      expect(requests.verify(input(1, String((boot + 1000) / 1000)))).toEqual({ ok: false, status: 401, error: "stale_request" });
      advance(1000);
      expect(requests.verify(input(4))).toEqual({ ok: true });
    });

    it("keeps the nonces of the verifier across the break", () => {
      const clock = store(), requests = verifier(clock);
      const first = input(1);
      expect(requests.verify(first)).toEqual({ ok: true });
      wall += 60_000;
      expect(requests.verify(input(2))).toEqual({ ok: false, status: 503, error: "busy" });
      expect(requests.verify(first)).toEqual({ ok: false, status: 401, error: "stale_request" });
      expect(requests.verify(input(1, String(wall / 1000)))).toEqual({ ok: false, status: 401, error: "replayed_request" });
    });

    it("refuses stored timestamps after the wall clock moves back, and recovers without a restart", () => {
      const clock = store(), requests = verifier(clock);
      advance(10_000);
      const stored = wall;
      expect(requests.verify(input(1))).toEqual({ ok: true });
      wall -= 20_000;
      expect(requests.verify(input(2))).toEqual({ ok: false, status: 503, error: "busy" });
      expect(requests.verify(input(3))).toEqual({ ok: false, status: 401, error: "stale_request" });
      expect(requests.verify(input(4, String(stored / 1000)))).toEqual({ ok: false, status: 401, error: "stale_request" });
      advance(19_000);
      expect(requests.verify(input(5, String(stored / 1000)))).toEqual({ ok: false, status: 401, error: "stale_request" });
      advance(2000);
      expect(requests.verify(input(6))).toEqual({ ok: true });
      expect(read().highWaterMs).toBe(wall);
    });

    it("refuses a clock that is far behind the stored bound until it catches up, without a restart", () => {
      writeFileSync(file, JSON.stringify({ v: 1, highWaterMs: boot + 60_000 }));
      const clock = store(), requests = verifier(clock);
      expect(requests.verify(input(1))).toEqual({ ok: false, status: 503, error: "busy" });
      advance(29_000);
      expect(requests.verify(input(2))).toEqual({ ok: false, status: 503, error: "busy" });
      advance(2000);
      // Close enough to answer, and the stored bound still applies.
      expect(requests.verify(input(3))).toEqual({ ok: false, status: 401, error: "stale_request" });
      expect(read().highWaterMs).toBe(boot + 60_000);
      advance(30_000);
      expect(requests.verify(input(4))).toEqual({ ok: true });
      expect(read().highWaterMs).toBe(wall);
    });

    it("applies the same check again when a step moves the clock behind the bound during the run", () => {
      const clock = store(), requests = verifier(clock);
      advance(30_000);
      expect(requests.verify(input(1))).toEqual({ ok: true });
      wall -= 90_000;
      expect(requests.verify(input(2))).toEqual({ ok: false, status: 503, error: "busy" });
      expect(requests.verify(input(3))).toEqual({ ok: false, status: 503, error: "busy" });
      advance(61_000);
      expect(requests.verify(input(4))).toEqual({ ok: false, status: 401, error: "stale_request" });
      advance(30_000);
      expect(requests.verify(input(5))).toEqual({ ok: true });
    });

    it("keeps a corrupt or unreadable record closed after the clock moves on", () => {
      writeFileSync(file, "{");
      const clock = store(), requests = verifier(clock);
      expect(requests.verify(input(1))).toEqual({ ok: false, status: 503, error: "busy" });
      advance(1000);
      expect(requests.verify(input(2))).toEqual({ ok: false, status: 503, error: "busy" });
      wall += 60_000;
      expect(requests.verify(input(3))).toEqual({ ok: false, status: 503, error: "busy" });
      advance(1000);
      expect(requests.verify(input(4))).toEqual({ ok: false, status: 503, error: "busy" });
      expect(readFileSync(file, "utf8")).toBe("{");
    });

    it("keeps the migration wait after a break", () => {
      markerFile("environment-id");
      const clock = store(), requests = verifier(clock);
      const bound = boot + 30_000;
      const busy = { ok: false, status: 503, error: "busy" };
      // 5001 ms is past the continuity tolerance (5000 ms is still continuous), so the anchors really move.
      wall += 5001;
      const second = () => String(Math.floor(wall / 1000));
      expect(requests.verify(input(1, second()))).toEqual(busy);
      expect((warn.mock.calls as unknown[][]).map(([message]) => String(message))).toContain("Cloud signed clock continuity is not available.");
      // The anchors now hold the present, and the migration window is still closed.
      expect(requests.verify(input(2, second()))).toEqual(busy);
      expect(read()).toEqual({ v: 1, highWaterMs: bound, migrationUntilMs: bound });
      advance(bound - wall);
      expect(wall).toBe(bound);
      expect(requests.verify(input(3))).toEqual(busy);
      advance(1000);
      expect(requests.verify(input(4))).toEqual({ ok: true });
      expect(read()).toEqual({ v: 1, highWaterMs: bound + 1000 });
    });

    it("re-anchors a verifier that has no shared store", () => {
      const requests = createCloudRequestVerifier({ secret: "fixture", now: () => wall, monoNow: () => mono, startedAt: wall, startedMono: mono });
      expect(requests.verify(input(1))).toEqual({ ok: true });
      wall += 60_000;
      expect(requests.verify(input(2))).toEqual({ ok: false, status: 503, error: "busy" });
      expect(requests.verify(input(3))).toEqual({ ok: true });
      wall -= 20_000;
      expect(requests.verify(input(4))).toEqual({ ok: false, status: 503, error: "busy" });
      expect(requests.verify(input(5))).toEqual({ ok: true });
      expect(warn).toHaveBeenCalledTimes(1);
    });
  });

  describe("a clock record that is missing on a set-up home", () => {
    let warn: ReturnType<typeof vi.spyOn>;
    const busy = { ok: false, status: 503, error: "busy" };
    const stale = { ok: false, status: 401, error: "stale_request" };
    const warned = () => (warn.mock.calls as unknown[][]).map(([message]) => String(message));
    beforeEach(() => { warn = vi.spyOn(console, "warn").mockImplementation(() => {}); });
    afterEach(() => warn.mockRestore());

    it("stays closed while the host clock is behind the newest state mtime, then accepts", () => {
      markerFile("environment-id");
      const first = verifier(store());
      advance(31_000);
      expect(first.verify(input(1))).toEqual({ ok: true });
      // The record is lost after init. The state kept changing while an earlier host clock ran 120 s ahead of this one.
      rmSync(file);
      markerFile("sessions.json", wall + 120_000);
      const requests = verifier(store());
      const bound = wall + 150_000;
      expect(read()).toEqual({ v: 1, highWaterMs: bound, migrationUntilMs: bound });
      expect(warned()).toContain("Cloud signed clock record is missing on a set-up home.");
      expect(requests.verify(input(2))).toEqual(busy);
      advance(120_000);
      expect(requests.verify(input(3))).toEqual(busy);
      advance(30_000);
      expect(wall).toBe(bound);
      expect(requests.verify(input(4))).toEqual(busy);
      expect(requests.nonceCount).toBe(0);
      advance(1000);
      expect(requests.verify(input(5))).toEqual({ ok: true });
      expect(read()).toEqual({ v: 1, highWaterMs: wall });
    });

    it("refuses a timestamp at or below the mtime-derived bound once the window is over", () => {
      markerFile("environment-id");
      markerFile("cloud-plan-tier.json", boot + 120_000);
      const requests = verifier(store());
      const bound = boot + 150_000;
      advance(150_000 + 1000);
      expect(requests.verify(input(1, String(bound / 1000)))).toEqual(stale);
      expect(requests.verify(input(2, String(bound / 1000 - 10)))).toEqual(stale);
      expect(requests.verify(input(3, String(bound / 1000 + 1)))).toEqual({ ok: true });
      expect(read()).toEqual({ v: 1, highWaterMs: bound + 1000 });
    });

    it("rounds the bound up to a whole second and never takes it below the boot bound", () => {
      markerFile("environment-id");
      markerFile("routine-holds.json", boot + 120_500);
      markerFile("cloud-sleep.json", boot - 500_000);
      verifier(store());
      expect(read()).toEqual({ v: 1, highWaterMs: boot + 151_000, migrationUntilMs: boot + 151_000 });
      rmSync(file);
      markerFile("routine-holds.json", boot - 900_000);
      verifier(store());
      expect(read()).toEqual({ v: 1, highWaterMs: boot + 30_000, migrationUntilMs: boot + 30_000 });
    });

    it("uses the newest of the state files that signed requests change", () => {
      markerFile("environment-id", boot - 10_000);
      markerFile("team-policy.json", boot + 40_000);
      markerFile("sessions.json.open", boot + 20_000);
      verifier(store());
      expect(read().highWaterMs).toBe(boot + 70_000);
    });

    it.skipIf(process.platform === "win32")("stays closed for good when a state file cannot be read", () => {
      markerFile("environment-id");
      // A link to itself: the marker exists, and reading its mtime fails with a code other than ENOENT.
      symlinkSync("sessions.json", join(dir, "sessions.json"));
      const requests = verifier(store());
      expect(requests.verify(input(1))).toEqual(busy);
      advance(3_600_000);
      expect(requests.verify(input(2))).toEqual(busy);
      expect(requests.nonceCount).toBe(0);
      expect(() => readFileSync(file)).toThrow();
      expect(warned().some((message) => message.includes("sessions.json"))).toBe(true);
      expect(warned().some((message) => message.includes(dir))).toBe(false);
    });

    it("says nothing about a missing record on a fresh home", () => {
      verifier(store());
      expect(warned()).not.toContain("Cloud signed clock record is missing on a set-up home.");
    });
  });

  // The init marker: it tells a record that is lost on a home that had one from a home that never had one.
  describe("the init marker", () => {
    let warn: ReturnType<typeof vi.spyOn>;
    const initFile = () => join(dir, "cloud-signed-clock.init");
    const busy = { ok: false, status: 503, error: "busy" };
    const lostWarning = "Cloud signed clock record is lost on a home that had one. Rotate the Cloud credentials.";
    const warned = () => (warn.mock.calls as unknown[][]).map(([message]) => String(message));
    // The formula is written out here, so the test does not depend on the code that it judges.
    const fingerprint = (secret: string) => createHash("sha256").update(`seira-cloud-signed-clock-key-v1\n${secret}`).digest("base64url");
    const keyed = (secret = "secret-one") => createCloudSignedClockStore({ dir, keyFingerprint: fingerprint(secret), now: () => wall, monoNow: () => mono, startedAt: wall, startedMono: mono });
    const marker = () => JSON.parse(readFileSync(initFile(), "utf8"));
    beforeEach(() => { warn = vi.spyOn(console, "warn").mockImplementation(() => {}); });
    afterEach(() => { warn.mockRestore(); markerWrite.fails = false; });

    it("names the key by a fingerprint of the secret and never holds the secret", () => {
      expect(cloudSignedKeyFingerprint("secret-one")).toBe(fingerprint("secret-one"));
      expect(cloudSignedKeyFingerprint("secret-one")).not.toBe(cloudSignedKeyFingerprint("secret-two"));
      keyed();
      expect(marker()).toEqual({ v: 1, key: fingerprint("secret-one") });
      expect(readFileSync(initFile(), "utf8")).not.toContain("secret-one");
      expect(warned().some((message) => message.includes("secret-one") || message.includes(fingerprint("secret-one")))).toBe(false);
    });

    it.skipIf(process.platform === "win32")("writes the marker with mode 600 after the first record of a fresh home", () => {
      const requests = verifier(keyed());
      expect(read()).toEqual({ v: 1, highWaterMs: 0 });
      expect(statSync(initFile()).mode & 0o777).toBe(0o600);
      expect(requests.verify(input(1))).toEqual({ ok: true });
    });

    it("keeps a record that was lost closed for good, whatever the clock does", () => {
      const first = verifier(keyed());
      advance(60_000);
      expect(first.verify(input(1))).toEqual({ ok: true });
      // The home is set up, and then the record is lost.
      markerFile("environment-id");
      rmSync(file);
      const requests = verifier(keyed());
      expect(requests.verify(input(2))).toEqual(busy);
      // Past the boot bound, the mtime bound and any request window.
      for (const ms of [31_000, 3_600_000, 30 * 86_400_000]) {
        advance(ms);
        expect(requests.verify(input(3))).toEqual(busy);
      }
      expect(requests.nonceCount).toBe(0);
      expect(warned().filter((message) => message === lostWarning)).toHaveLength(1);
      expect(warned()).not.toContain("Cloud signed clock record is missing on a set-up home.");
      // A restart does not help: the record is not recreated.
      advance(86_400_000);
      expect(verifier(keyed()).verify(input(4))).toEqual(busy);
      expect(() => readFileSync(file)).toThrow();
      expect(marker().key).toBe(fingerprint("secret-one"));
    });

    it("starts fresh when the record is lost and the secret was rotated", () => {
      expect(verifier(keyed("secret-one")).verify(input(1))).toEqual({ ok: true });
      markerFile("environment-id");
      rmSync(file);
      const requests = verifier(keyed("secret-two"));
      expect(read()).toEqual({ v: 1, highWaterMs: 0 });
      expect(marker()).toEqual({ v: 1, key: fingerprint("secret-two") });
      expect(warned()).not.toContain(lostWarning);
      expect(warned()).not.toContain("Cloud signed clock record is missing on a set-up home.");
      expect(requests.verify(input(2))).toEqual({ ok: true });
      expect(read().highWaterMs).toBe(wall);
    });

    const goodKey = fingerprint("secret-one");
    const bad = ["{", "null", "[]", JSON.stringify({ v: 2, key: goodKey }), JSON.stringify({ v: 1 }), JSON.stringify({ v: 1, key: "" }), JSON.stringify({ v: 1, key: 7 }), JSON.stringify({ v: 1, key: "short" })];
    it.each(bad)("fails closed on a corrupt marker, with the record lost: %s", (text) => {
      writeFileSync(initFile(), text);
      markerFile("environment-id");
      const requests = verifier(keyed());
      expect(requests.verify(input(1))).toEqual(busy);
      advance(3_600_000);
      expect(requests.verify(input(2))).toEqual(busy);
      expect(requests.nonceCount).toBe(0);
      expect(() => readFileSync(file)).toThrow();
      expect(readFileSync(initFile(), "utf8")).toBe(text);
    });

    it.each(bad)("fails closed on a corrupt marker, with the record present: %s", (text) => {
      writeFileSync(file, JSON.stringify({ v: 1, highWaterMs: boot - 1000 }));
      writeFileSync(initFile(), text);
      const requests = verifier(keyed());
      expect(requests.verify(input(1))).toEqual(busy);
      expect(read()).toEqual({ v: 1, highWaterMs: boot - 1000 });
      expect(readFileSync(initFile(), "utf8")).toBe(text);
    });

    it.skipIf(process.platform === "win32")("fails closed on a marker that cannot be read", () => {
      markerFile("environment-id");
      symlinkSync("cloud-signed-clock.init", initFile());
      const requests = verifier(keyed());
      expect(requests.verify(input(1))).toEqual(busy);
      advance(3_600_000);
      expect(requests.verify(input(2))).toEqual(busy);
      expect(requests.nonceCount).toBe(0);
      expect(() => readFileSync(file)).toThrow();
      expect(warned().some((message) => message.includes(dir))).toBe(false);
    });

    it.skipIf(process.platform === "win32")("writes the marker with mode 600 for a record that an earlier version wrote", () => {
      writeFileSync(file, JSON.stringify({ v: 1, highWaterMs: boot - 1000 }));
      const requests = verifier(keyed());
      expect(marker()).toEqual({ v: 1, key: goodKey });
      expect(statSync(initFile()).mode & 0o777).toBe(0o600);
      expect(read()).toEqual({ v: 1, highWaterMs: boot - 1000 });
      expect(requests.verify(input(1))).toEqual({ ok: true });
    });

    it("keeps the record and rewrites the marker when the marker names another key", () => {
      writeFileSync(file, JSON.stringify({ v: 1, highWaterMs: boot + 5000 }));
      writeFileSync(initFile(), JSON.stringify({ v: 1, key: fingerprint("secret-old") }));
      const clock = keyed("secret-two");
      expect(marker()).toEqual({ v: 1, key: fingerprint("secret-two") });
      // The high-water never goes down: the timestamps up to it stay refused.
      expect(read()).toEqual({ v: 1, highWaterMs: boot + 5000 });
      expect(clock.refusal(boot / 1000 + 5)).toBe("stale_request");
    });

    it("still applies the migration bound to a set-up home from before the marker, then writes the marker", () => {
      markerFile("environment-id");
      const requests = verifier(keyed());
      const bound = boot + 30_000;
      expect(read()).toEqual({ v: 1, highWaterMs: bound, migrationUntilMs: bound });
      expect(marker()).toEqual({ v: 1, key: goodKey });
      expect(warned()).toContain("Cloud signed clock record is missing on a set-up home.");
      expect(warned()).not.toContain(lostWarning);
      expect(requests.verify(input(1))).toEqual(busy);
      advance(31_000);
      expect(requests.verify(input(2, String(bound / 1000 + 1)))).toEqual({ ok: true });
    });

    it("leaves a marker of the same key alone", () => {
      keyed();
      const before = readFileSync(initFile(), "utf8");
      const old = (boot - 120_000) / 1000;
      utimesSync(initFile(), old, old);
      keyed();
      expect(readFileSync(initFile(), "utf8")).toBe(before);
      expect(statSync(initFile()).mtimeMs).toBe(old * 1000);
    });

    it.each([["a fresh home", false], ["a home with a record", true]] as const)("stays closed when the marker cannot be written, on %s", (_name, withRecord) => {
      if (withRecord) writeFileSync(file, JSON.stringify({ v: 1, highWaterMs: boot - 1000 }));
      markerWrite.fails = true;
      const requests = verifier(keyed());
      expect(requests.verify(input(1))).toEqual(busy);
      advance(3_600_000);
      expect(requests.verify(input(2))).toEqual(busy);
      expect(requests.nonceCount).toBe(0);
      expect(warned()).toContain("Cloud signed clock init marker cannot be written.");
      // The record is written before the marker, and a restart with a usable marker path finishes the job.
      if (!withRecord) expect(read()).toEqual({ v: 1, highWaterMs: 0 });
      markerWrite.fails = false;
      advance(1000);
      expect(verifier(keyed()).verify(input(3))).toEqual({ ok: true });
      expect(marker().key).toBe(goodKey);
    });

    // One credential feeds the store's fingerprint, the verifier's secret and the signatures, so the pair cannot drift apart.
    const credential = (secret: string) => {
      const keyFingerprint = fingerprint(secret);
      const start = () => {
        const clockStore = createCloudSignedClockStore({ dir, keyFingerprint, now: () => wall, monoNow: () => mono, startedAt: wall, startedMono: mono });
        return createCloudRequestVerifier({ secret, clockStore, now: () => wall, monoNow: () => mono });
      };
      const sign = (n: number, timestamp = String(Math.floor(wall / 1000))) => {
        const nonce = `nonce-${String(n).padStart(12, "0")}`;
        return { timestamp, nonce, method: "GET", target: "/fixture", body: "", signature: `v1=${cloudRequestSignature(secret, timestamp, nonce, "GET", "/fixture", "")}` };
      };
      return { keyFingerprint, start, sign };
    };

    // A defensive check of the fixture pair and of the boot rules, not an end-to-end test of a credential rotation: the
    // control plane has no rotation step yet, so the new credential here is only another secret on the same home.
    it("defensive: after a credential change the stopped credential is refused, the new one is accepted, and the valid record is kept", () => {
      const stopped = credential("secret-stopped"), active = credential("secret-active");
      expect(stopped.keyFingerprint).not.toBe(active.keyFingerprint);
      const before = stopped.start();
      advance(5000);
      expect(before.verify(stopped.sign(1))).toEqual({ ok: true });
      const kept = read();
      expect(kept.highWaterMs).toBe(wall);
      expect(marker().key).toBe(stopped.keyFingerprint);

      // The home restarts with the active credential: store fingerprint and verifier secret both come from it.
      advance(1000);
      const after = active.start();
      expect(marker().key).toBe(active.keyFingerprint);
      expect(read()).toEqual(kept);
      expect(warned()).not.toContain(lostWarning);
      // The stopped credential no longer signs anything this home accepts, and a refused request leaves no trace.
      expect(after.verify(stopped.sign(2))).toEqual({ ok: false, status: 401, error: "invalid_signature" });
      expect(after.nonceCount).toBe(0);
      expect(read()).toEqual(kept);
      // The active credential works, and the high-water only moves up.
      expect(after.verify(active.sign(3))).toEqual({ ok: true });
      expect(read().highWaterMs).toBe(wall);
      expect(read().highWaterMs).toBeGreaterThan(kept.highWaterMs);
    });

    // A backup restore keeps the destination's own record and marker (workspace-backup-policy.ts). When the destination never had
    // them, it is a set-up home from before the marker: it is busy for the migration bound, and it opens after that. This pins
    // that behaviour, so nobody takes it for the permanent closure of a lost record.
    it("treats a set-up home that has neither file as the first upgrade: busy for the bound, then open, unlike a lost record", () => {
      markerFile("environment-id");
      markerFile("sessions.json", boot + 5000);
      const requests = verifier(keyed());
      const bound = boot + 35_000;
      expect(read()).toEqual({ v: 1, highWaterMs: bound, migrationUntilMs: bound });
      expect(warned()).toContain("Cloud signed clock record is missing on a set-up home.");
      expect(warned()).not.toContain(lostWarning);
      expect(requests.verify(input(1))).toEqual(busy);
      advance(35_000);
      expect(wall).toBe(bound);
      expect(requests.verify(input(2))).toEqual(busy);
      expect(requests.nonceCount).toBe(0);
      advance(1000);
      expect(requests.verify(input(3, String(bound / 1000)))).toEqual({ ok: false, status: 401, error: "stale_request" });
      expect(requests.verify(input(4))).toEqual({ ok: true });
      expect(marker()).toEqual({ v: 1, key: fingerprint("secret-one") });
      // A lost record on a home that had both files never opens again.
      rmSync(file);
      const lost = verifier(keyed());
      advance(3_600_000);
      expect(lost.verify(input(5))).toEqual(busy);
    });

    it("writes a marker only for a store that has a key fingerprint", () => {
      verifier(store());
      expect(() => readFileSync(initFile())).toThrow();
      verifier(keyed());
      expect(marker()).toEqual({ v: 1, key: goodKey });
    });
  });

  it("keeps nonce capacity separate and refuses additions without evicting valid nonces", () => {
    const clock = store(), a = verifier(clock), b = verifier(clock);
    for (let i = 0; i < 10_000; i++) { if (!a.verify(input(i)).ok) throw new Error("Fixture nonce refused"); }
    const count = a.nonceCount;
    expect(a.verify(input(10_000))).toEqual({ ok: false, status: 503, error: "busy" });
    expect(a.nonceCount).toBe(count);
    expect(a.verify(input(0))).toEqual({ ok: false, status: 401, error: "replayed_request" });
    expect(b.verify(input(0, "1000", "/other-fixture"))).toEqual({ ok: true });
    expect(b.nonceCount).toBe(1);
    expect(a.nonceCount).toBe(10_000);
  });
  it("measures signed verification with a durable write for each timestamp", () => {
    const clock = store(), requests = verifier(clock);
    const times: number[] = [];
    for (let i = 0; i < 100; i++) {
      advance(1000);
      const request = input(i);
      const start = performance.now();
      const verdict = requests.verify(request);
      times.push(performance.now() - start);
      expect(verdict).toEqual({ ok: true });
    }
    times.sort((a, b) => a - b);
    console.info(`Signed verify with fsync (n=${times.length}): p95=${times[94]!.toFixed(3)} ms p99=${times[98]!.toFixed(3)} ms`);
    expect(read().highWaterMs).toBe(wall);
  });
});
