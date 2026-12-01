import { describe, expect, it, vi } from "vitest";

import { prepareElectron } from "./prepare-electron.mjs";

const setup = (statuses) => {
  const run = vi.fn();
  for (const status of statuses) run.mockReturnValueOnce(status);
  return { run, sleep: vi.fn(async () => {}), log: vi.fn() };
};

describe("prepareElectron", () => {
  it("returns 0 when a later attempt passes", async () => {
    const fakes = setup([1, 0]);
    expect(await prepareElectron(fakes)).toBe(0);
    expect(fakes.run).toHaveBeenCalledTimes(2);
  });

  it("returns the last failure status after 3 failed attempts and names the count", async () => {
    const fakes = setup([1, 1, 7]);
    expect(await prepareElectron(fakes)).toBe(7);
    expect(fakes.run).toHaveBeenCalledTimes(3);
    expect(fakes.log.mock.calls.flat().join("\n")).toContain("3 attempts");
  });

  it("waits longer before each next attempt", async () => {
    const fakes = setup([1, 1, 1]);
    await prepareElectron(fakes);
    expect(fakes.sleep.mock.calls.map(([ms]) => ms)).toEqual([10000, 20000]);
  });

  it("returns 0 with one attempt and no wait when Electron is ready", async () => {
    const fakes = setup([0]);
    expect(await prepareElectron(fakes)).toBe(0);
    expect(fakes.run).toHaveBeenCalledTimes(1);
    expect(fakes.sleep).not.toHaveBeenCalled();
  });
});
