import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import type { WhatsAppDriver } from "./driver.ts";
import { createWhatsAppHost } from "./host.ts";

vi.mock("./numbers-config.ts", async (original) => {
  const real = await original<typeof import("./numbers-config.ts")>();
  return { ...real, openNumbersConfig: (dir: string) => ({ ...real.openNumbersConfig(dir), write: () => { throw new Error("disk"); } }) };
});

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const run of cleanup.splice(0).reverse()) await run();
});

/** The host at a start with two numbers, whose removal of n1 is not finished. */
function started() {
  const dataDir = mkdtempSync(join(tmpdir(), "seira-wa-host-removal-"));
  cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
  mkdirSync(join(dataDir, "wa"));
  writeFileSync(join(dataDir, "wa", "numbers.json"), JSON.stringify({ numbers: [{ id: "n1", holders: [] }, { id: "n2", holders: [] }] }));
  writeFileSync(join(dataDir, "wa", "removals.json"), JSON.stringify({ numbers: ["n1"] }));
  const registered: string[] = [];
  const request = vi.fn(async () => ({ ok: false, error: "unavailable", uncertain: false }));
  const driver = {
    onEvent: () => () => {}, onStatus: () => () => {}, start: () => {}, stop: async () => {}, unregister: () => {},
    register: (id: string) => void registered.push(id),
    request,
  } as unknown as WhatsAppDriver;
  const host = createWhatsAppHost({
    dataDir, enabled: () => true, available: () => true, turnHeld: () => false,
    installer: { state: () => ({ phase: "installed" }), verifiedExecutable: () => process.execPath, install: async () => {}, newerThanStarted: () => false, removeOldBuilds: async () => {} },
    supervise: () => driver,
    store: {} as never, startTurn: async () => {}, threadBusy: () => false, canStart: () => true, botName: () => undefined, canConfine: () => true,
    runningTurns: () => new Map(), departments: () => new Map(), words: () => ({ title: "", newMessage: "" }),
    log: () => {},
  });
  cleanup.push(() => host.stop());
  host.start();
  return { host, registered, request };
}

it("does not connect a number again whose removal is not finished, also when its record is still there", () => {
  expect(started().registered).toEqual(["n2"]);
});

it("stops trying a removal when the host stops", async () => {
  vi.useFakeTimers();
  const { host, request } = started();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(request).toHaveBeenCalledTimes(2);
  await host.stop();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(request).toHaveBeenCalledTimes(2);
});
