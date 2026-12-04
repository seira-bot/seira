import { expect, it, vi } from "vitest";
import * as home from "../cloud-home.ts";
import { createCloudSignedRoutes } from "./cloud-signed.ts";

it("gives all signed route verifiers the same clock store", () => {
  const pairing = vi.spyOn(home, "createCloudPairing");
  const verifier = vi.spyOn(home, "createCloudRequestVerifier");
  try {
    const clockStore = { refusal: () => "busy" as const, accept: () => false };
    const deps = {
      clockStore,
      secret: "fixture",
      sessions: {} as Parameters<typeof createCloudSignedRoutes>[0]["sessions"],
      health: {} as Parameters<typeof createCloudSignedRoutes>[0]["health"],
    };
    createCloudSignedRoutes(deps);
    expect(pairing).toHaveBeenCalledTimes(1);
    expect(pairing.mock.calls[0]?.[0].clockStore).toBe(clockStore);
    expect(verifier).toHaveBeenCalledTimes(8);
    for (const [options] of verifier.mock.calls) expect(options.clockStore).toBe(clockStore);
  } finally {
    pairing.mockRestore();
    verifier.mockRestore();
  }
});
