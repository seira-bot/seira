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
  for (const run of cleanup.splice(0).reverse()) await run();
});

it("does not connect a number again whose removal is not finished, also when its record is still there", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "seira-wa-host-removal-"));
  cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
  mkdirSync(join(dataDir, "wa"));
  writeFileSync(join(dataDir, "wa", "numbers.json"), JSON.stringify({ numbers: [{ id: "n1", holders: [] }, { id: "n2", holders: [] }] }));
  writeFileSync(join(dataDir, "wa", "removals.json"), JSON.stringify({ numbers: ["n1"] }));
  const registered: string[] = [];
  const driver = {
    onEvent: () => () => {}, onStatus: () => () => {}, start: () => {}, stop: async () => {}, unregister: () => {},
    register: (id: string) => void registered.push(id),
    request: async () => ({ ok: false, error: "unavailable", uncertain: false }),
  } as unknown as WhatsAppDriver;
  const host = createWhatsAppHost({
    dataDir, enabled: () => true, available: () => true, turnHeld: () => false,
    installer: { state: () => ({ phase: "installed" }), verifiedExecutable: () => process.execPath, install: async () => {}, newerThanStarted: () => false, removeOldBuilds: async () => {} },
    supervise: () => driver,
    store: {} as never, startTurn: async () => {}, threadBusy: () => false, canStart: () => true, canConfine: () => true,
    runningTurns: () => new Map(), departments: () => new Map(), words: () => ({ title: "", newMessage: "" }),
    log: () => {},
  });
  cleanup.push(() => host.stop());
  host.start();
  expect(registered).toEqual(["n2"]);
});
