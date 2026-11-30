import { describe, expect, it } from "vitest";

import type { ContainerComputerStatus } from "./container-computer.ts";
import { createLocalVmDownloadOffers, localVmNeedsImage } from "./local-vm-download-offers.ts";

describe("a Private desktop that needs only its image", () => {
  const base = { runtime: "podman", daemonUp: true, image: true, container: "missing", create_supported: true, ready: false } as unknown as ContainerComputerStatus;
  it("is one whose runtime runs and that has no desktop and no image yet", () => {
    const missingImage = { ...base, image: false };
    expect(localVmNeedsImage(missingImage)).toBe(true);
    expect(localVmNeedsImage(base)).toBe(false);
    expect(localVmNeedsImage({ ...missingImage, daemonUp: false })).toBe(false);
    expect(localVmNeedsImage({ ...missingImage, runtime: null })).toBe(false);
    expect(localVmNeedsImage({ ...missingImage, container: "stopped" })).toBe(false);
    expect(localVmNeedsImage({ ...missingImage, create_supported: false })).toBe(false);
  });
});

describe("a Private desktop download offer", () => {
  it("only offers on the first pick, and agrees once the person wrote after the offer", () => {
    const offers = createLocalVmDownloadOffers();
    expect(offers.pick("t1", "m1")).toBe(false);
    // A second pick before the person answers is still only the offer.
    expect(offers.pick("t1", "m1")).toBe(false);
    expect(offers.agreed("t1")).toBe(false);
    expect(offers.pick("t1", "m2")).toBe(true);
    expect(offers.agreed("t1")).toBe(true);
    // Another conversation has its own offer.
    expect(offers.agreed("t2")).toBe(false);
    expect(offers.pick("t2", "m2")).toBe(false);
  });

  it("asks again after the download it agreed to", () => {
    const offers = createLocalVmDownloadOffers();
    offers.pick("t1", null);
    expect(offers.pick("t1", "m1")).toBe(true);
    offers.done("t1");
    expect(offers.agreed("t1")).toBe(false);
    expect(offers.pick("t1", "m1")).toBe(false);
  });
});
