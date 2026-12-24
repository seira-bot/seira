// The links on the real host, supervisor and pipes, with the fake program: codes on time, cancel, expiry and a stop.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

import type { WhatsAppLinkStarted, WhatsAppLinkView } from "../../shared/whatsapp-link.ts";
import { hostTimeout } from "../testing/host-timeout.ts";
import { createWhatsAppHost, type WhatsAppHost } from "./host.ts";
import { createWhatsAppSupervisor } from "./supervisor.ts";

const fake = fileURLToPath(new URL("../testing/fake-seira-wa.mjs", import.meta.url));
const SELF = "15550100505@s.whatsapp.net";
const ME = "me";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
});

function setup(args: string[], dataDir = mkdtempSync(join(tmpdir(), "seira-wa-link-"))) {
  cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const phone = join(dataDir, "phone-linked"), log = join(dataDir, "received.jsonl"), logged: string[] = [];
  const host: WhatsAppHost = createWhatsAppHost({
    dataDir, enabled: () => true, available: () => true, turnHeld: () => false,
    installer: { state: () => ({ phase: "installed" }), verifiedExecutable: () => process.execPath, install: async () => {}, newerThanStarted: () => false, removeOldBuilds: async () => {} },
    supervise: (options) => createWhatsAppSupervisor({ ...options, args: [fake, `--account=${SELF}`, `--link-when=${phone}`, `--log=${log}`, ...args] }),
    store: {} as never, startTurn: async () => {}, threadBusy: () => false, canStart: () => true, botName: () => undefined, canConfine: () => true,
    runningTurns: () => new Map([["b1", 0]]), departments: () => new Map(), words: () => ({ title: "", newMessage: "" }),
    log: (line) => logged.push(line),
  });
  cleanup.push(() => host.stop());
  host.start();
  const read = (id: string) => host.links()!.read(ME, id);
  const received = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((row) => (JSON.parse(row) as { type: string }).type).filter((type) => type !== "numbers") : []);
  const file = (name: string) => { try { return JSON.parse(readFileSync(join(dataDir, "wa", name), "utf8")) as { numbers: { id: string }[] | string[] }; } catch { return { numbers: [] }; } };
  return { host, dataDir, logged, read, received, linked: () => writeFileSync(phone, ""), numbers: () => file("numbers.json").numbers, removals: () => file("removals.json").numbers };
}

function begun(started: WhatsAppLinkStarted | "busy" | "failed" | undefined): string {
  if (started === undefined || typeof started === "string") throw new Error(started);
  return started.id;
}

const until = (read: () => WhatsAppLinkView | undefined, wanted: Partial<WhatsAppLinkView> & { code?: string }) =>
  expect.poll(read, { timeout: hostTimeout(5_000), interval: 20 }).toMatchObject(wanted);

it("AC-06: has each new QR code at once, and starts to work with the number on the running server", async () => {
  const { host, read, linked, numbers, removals, dataDir, logged } = setup([`--link-codes=${JSON.stringify([["qr-one", 1], ["qr-two", 60]])}`]);
  const id = begun(host.links()!.start(ME, { method: "qr" }));
  await until(() => read(id), { phase: "code", code: "qr-one" });
  const issued = Date.now() + 1_000;
  await until(() => read(id), { phase: "code", code: "qr-two" });
  expect(Date.now() - issued).toBeLessThan(hostTimeout(1_000));
  linked();
  await until(() => read(id), { phase: "linked", phone: "+15550100505" });
  const view = read(id) as Extract<WhatsAppLinkView, { phase: "linked" }>;
  expect(numbers()).toMatchObject([{ id: view.number, holders: [] }]);
  expect(removals()).toEqual([]);
  expect(host.links()!.setUp(view.number, { name: "Shop", holder: { kind: "bot", id: "b1", scope: "new" } })).toBe("saved");
  await host.stop();
  expect(host.links()).toBeUndefined();
  const chats = new DatabaseSync(join(dataDir, "wa", "chats.db"), { readOnly: true });
  try {
    expect(chats.prepare("SELECT number_id FROM wa_number").all()).toEqual([{ number_id: view.number }]);
  } finally {
    chats.close();
  }
  expect(logged).toEqual([]);
}, hostTimeout(20_000));

it("AC-07: has the pairing code with its 8 characters", async () => {
  const { host, read } = setup([`--link-codes=${JSON.stringify([["K7QD-2PXM", 60]])}`]);
  const id = begun(host.links()!.start(ME, { method: "code", phone: "+15550100505" }));
  await until(() => read(id), { phase: "code", method: "code", code: "K7QD-2PXM" });
}, hostTimeout(20_000));

it("ends the link in the program when it is cancelled, and leaves no number behind", async () => {
  const { host, read, received, linked, numbers, removals } = setup([`--link-codes=${JSON.stringify([["qr-one", 60]])}`]);
  const id = begun(host.links()!.start(ME, { method: "qr" }));
  await until(() => read(id), { code: "qr-one" });
  expect(host.links()!.cancel(ME, id)).toBe(true);
  await expect.poll(received, { timeout: hostTimeout(5_000) }).toEqual(["link_qr", "logout"]);
  linked();
  await expect.poll(removals, { timeout: hostTimeout(5_000) }).toEqual([]);
  expect(numbers()).toEqual([]);
}, hostTimeout(20_000));

it("says that a link expired, and leaves no number behind", async () => {
  const { host, read, numbers, removals } = setup([`--link-codes=${JSON.stringify([["qr-one", 1]])}`]);
  const id = begun(host.links()!.start(ME, { method: "qr" }));
  await until(() => read(id), { code: "qr-one" });
  await until(() => read(id), { phase: "ended", reason: "expired" });
  await expect.poll(removals, { timeout: hostTimeout(5_000) }).toEqual([]);
  expect(numbers()).toEqual([]);
}, hostTimeout(20_000));

it("forgets an open link when WhatsApp stops, and signs its number out at the next start", async () => {
  const { host, read, received, numbers, removals } = setup([`--link-codes=${JSON.stringify([["qr-one", 60]])}`]);
  const id = begun(host.links()!.start(ME, { method: "qr" }));
  await until(() => read(id), { code: "qr-one" });
  const before = host.links()!;
  await host.stop();
  expect(before.read(ME, id)).toBeUndefined();
  expect(removals()).toHaveLength(1);
  host.start();
  expect(read(id)).toBeUndefined();
  await expect.poll(received, { timeout: hostTimeout(8_000) }).toEqual(["link_qr", "shutdown", "logout"]);
  await expect.poll(removals, { timeout: hostTimeout(5_000) }).toEqual([]);
  expect(numbers()).toEqual([]);
}, hostTimeout(30_000));
