import { expect, it } from "vitest";
import { cloudSignedClockRefusal } from "./cloud-home.ts";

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
