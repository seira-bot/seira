import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cloudRequestSignature, cloudSignedClockRefusal, cloudSignedHomeWasSetUp, createCloudRequestVerifier, createCloudSignedClockStore } from "./cloud-home.ts";

it("applies the permitted clock difference on first start", () => {
  const boot = 1_000_000;
  const wall = boot + 600_000;
  const mono = 600_000;
  expect(cloudSignedClockRefusal(1000, boot, 0, boot, 0)).toBeNull();
  expect(cloudSignedClockRefusal(1031, boot + 31_000, 31_000, boot, 0)).toBeNull();
  expect(cloudSignedClockRefusal(1600, wall, mono, boot, 0)).toBeNull();
  expect(cloudSignedClockRefusal(1300, wall, mono, boot, 0)).toBeNull();
  expect(cloudSignedClockRefusal(1299, wall, mono, boot, 0)).toBe("stale_request");
  expect(cloudSignedClockRefusal(1630, wall, mono, boot, 0)).toBeNull();
  expect(cloudSignedClockRefusal(1631, wall, mono, boot, 0)).toBe("stale_request");
});

it("reports a backward wall clock as busy", () => {
  const boot = 1_000_000;
  expect(cloudSignedClockRefusal(1060, boot + 60_000, 65_000, boot, 0)).toBeNull();
  expect(cloudSignedClockRefusal(1060, boot + 60_000, 65_001, boot, 0)).toBe("busy");
});

it("accepts ordinary clock drift and rejects a forward clock discontinuity", () => {
  const boot = 1_000_000;
  expect(cloudSignedClockRefusal(1060, boot + 60_100, 60_000, boot, 0)).toBeNull();
  expect(cloudSignedClockRefusal(1060, boot + 65_001, 60_000, boot, 0)).toBe("busy");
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
  const advance = (ms: number) => { wall += ms; mono += ms; };
  const verifier = (clockStore: ReturnType<typeof store>) => createCloudRequestVerifier({
    secret: "fixture", clockStore, now: () => wall, monoNow: () => mono,
  });
  function input(n: number, timestamp = String(wall / 1000), target = "/fixture") {
    const nonce = `nonce-${String(n).padStart(12, "0")}`;
    const method = "GET", body = "";
    return { timestamp, nonce, method, target, body, signature: `v1=${cloudRequestSignature("fixture", timestamp, nonce, method, target, body)}` };
  }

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
    writeFileSync(join(dir, marker), "fixture");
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
    writeFileSync(join(dir, "environment-id"), "fixture");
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
      expect(clock.refusal(1080)).toBe("busy");
      expect(readFileSync(file, "utf8")).toBe(record);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally { warn.mockRestore(); }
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
