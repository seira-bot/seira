import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cloudSignedClockRefusal, createCloudSignedClockStore } from "./cloud-home.ts";

it("applies the startup window and the permitted clock difference", () => {
  const boot = 1_000_000;
  const wall = boot + 600_000;
  const mono = 600_000;
  expect(cloudSignedClockRefusal(1030, boot + 30_000, 30_000, boot, 0)).toBe("stale_request");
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

  it("retains a conservative timestamp bound across store instances", () => {
    const first = store();
    wall += 60_000; mono += 60_000;
    first.refresh();
    expect(first.refusal(1060)).toBeNull();
    const second = store();
    expect(second.refusal(1060)).toBe("busy");
    wall += 121_000; mono += 121_000;
    second.refresh();
    expect(second.refusal(1060)).toBe("stale_request");
  });

  it("does not open the clock gate until the persisted bound is passed", () => {
    writeFileSync(file, JSON.stringify({ v: 1, highWaterMs: boot + 600_000 }));
    const clock = store();
    expect(clock.refusal(1000)).toBe("busy");
    wall += 631_000; mono += 631_000;
    clock.refresh();
    expect(clock.refusal(1000)).toBe("stale_request");
    expect(clock.refusal(1631)).toBeNull();
  });

  it.each(["{", '{"v":2,"highWaterMs":1000000}', '{"v":1,"highWaterMs":-1}'])("fails closed on an invalid record", (record) => {
    writeFileSync(file, record);
    const clock = store();
    expect(clock.refusal(1060)).toBe("busy");
    clock.refresh();
    expect(readFileSync(file, "utf8")).toBe(record);
  });

  it("uses the start bound and creates a private file on first start", () => {
    const clock = store();
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ v: 1, highWaterMs: boot + 120_000 });
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    wall += 31_000; mono += 31_000;
    expect(clock.refusal(1030)).toBe("stale_request");
    expect(clock.refusal(1031)).toBeNull();
  });

  it("keeps the gate closed when a reservation write fails", () => {
    const clock = store();
    rmSync(file);
    mkdirSync(file);
    wall += 120_000; mono += 120_000;
    clock.refresh();
    expect(clock.refusal(1121)).toBe("busy");
    expect(clock.refusal(1120)).toBe("busy");
  });

  it("closes the gate when the clock record cannot be read", () => {
    mkdirSync(file);
    const clock = store();
    expect(clock.refusal(1060)).toBe("busy");
    clock.refresh();
    expect(clock.refusal(1060)).toBe("busy");
  });

  it("restores the gate only after a successful reservation write", () => {
    const clock = store();
    rmSync(file);
    mkdirSync(file);
    wall += 60_000; mono += 60_000;
    clock.refresh();
    expect(clock.refusal(1060)).toBe("busy");
    rmSync(file, { recursive: true });
    clock.refresh();
    expect(clock.refusal(1060)).toBeNull();
  });

  it("logs a clock discontinuity only once and does not persist it", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const clock = store();
      const record = readFileSync(file, "utf8");
      wall += 80_000; mono += 60_000;
      expect(clock.refusal(1080)).toBe("busy");
      clock.refresh();
      expect(clock.refusal(1080)).toBe("busy");
      expect(readFileSync(file, "utf8")).toBe(record);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally { warn.mockRestore(); }
  });

  it("refuses a timestamp outside the durable reservation", () => {
    const clock = store();
    wall += 100_000; mono += 100_000;
    expect(clock.refusal(1120)).toBeNull();
    expect(clock.refusal(1121)).toBe("busy");
    expect(JSON.parse(readFileSync(file, "utf8")).highWaterMs).toBe(boot + 120_000);
  });
});
