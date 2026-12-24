// The links on the real host, supervisor and pipes, with the fake program: codes on time, cancel, expiry and a stop.
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

import type { WhatsAppLinkView } from "../../shared/whatsapp-link.ts";
import { hostTimeout } from "../testing/host-timeout.ts";
import { createWhatsAppHost, type WhatsAppHost } from "./host.ts";
import { type ChatStore, openChatStore } from "./chat-store.ts";
import type { WhatsAppLinks } from "./links.ts";
import { openNumbersConfig, type WaHolder } from "./numbers-config.ts";
import { createWhatsAppSupervisor } from "./supervisor.ts";

const fake = fileURLToPath(new URL("../testing/fake-seira-wa.mjs", import.meta.url));
const SELF = "15550100505@s.whatsapp.net";
const ANN = "1555010001@s.whatsapp.net";
const ME = "me";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
});

function setup(args: string[], dataDir = mkdtempSync(join(tmpdir(), "seira-wa-link-"))) {
  cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const phone = join(dataDir, "phone-linked"), log = join(dataDir, "received.jsonl"), session = join(dataDir, "session.json"), logged: string[] = [];
  const host: WhatsAppHost = createWhatsAppHost({
    dataDir, enabled: () => true, available: () => true, turnHeld: () => false,
    installer: { state: () => ({ phase: "installed" }), verifiedExecutable: () => process.execPath, install: async () => {}, newerThanStarted: () => false, removeOldBuilds: async () => {} },
    supervise: (options) => createWhatsAppSupervisor({ ...options, args: [fake, `--account=${SELF}`, `--link-when=${phone}`, `--log=${log}`, `--session=${session}`, ...args] }),
    store: {} as never, startTurn: async () => {}, threadBusy: () => false, canStart: () => true, botName: () => undefined, canConfine: () => true,
    runningTurns: () => new Map([["b1", 0]]), departments: () => new Map(), words: () => ({ title: "", newMessage: "" }),
    log: (line) => logged.push(line),
  });
  cleanup.push(() => host.stop());
  host.start();
  const read = (id: string) => host.links()!.read(ME, id);
  // The program polls for this file, and an empty one means the number's own phone: it must appear with its address.
  const linked = (address = "") => { writeFileSync(`${phone}.new`, address); renameSync(`${phone}.new`, phone); };
  const received = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((row) => (JSON.parse(row) as { type: string }).type).filter((type) => type !== "numbers") : []);
  const file = (name: string) => { try { return JSON.parse(readFileSync(join(dataDir, "wa", name), "utf8")) as { numbers: { id: string }[] | string[] }; } catch { return { numbers: [] }; } };
  return { host, dataDir, logged, read, received, linked, session: (linked: object) => writeFileSync(session, JSON.stringify(linked)), phoneAway: () => rmSync(phone), numbers: () => file("numbers.json").numbers, removals: () => file("removals.json").numbers };
}

function begun(started: ReturnType<WhatsAppLinks["start"]> | undefined): string {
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

/** A linked number of the fake phone, with a bot. */
async function linkOne({ host, read, linked, phoneAway }: ReturnType<typeof setup>, address = SELF): Promise<string> {
  const id = begun(host.links()!.start(ME, { method: "qr" }));
  await until(() => read(id), { phase: "code" });
  linked(address);
  await until(() => read(id), { phase: "linked" });
  phoneAway();
  const { number } = read(id) as Extract<WhatsAppLinkView, { phase: "linked" }>;
  expect(host.links()!.setUp(number, { name: "Shop", holder: { kind: "bot", id: "b1", scope: "all" } })).toBe("saved");
  return number;
}
const codes = `--link-codes=${JSON.stringify([["qr-one", 60]])}`;
const listed = (host: WhatsAppHost, wanted: object[]) => expect.poll(() => host.numbers()!.list(), { timeout: hostTimeout(5_000), interval: 20 }).toMatchObject(wanted);

it("AC-22: shows a number that was signed out while the server was off, and links it again with its bots, rules and chat owners", async () => {
  const context = setup([codes]);
  const { host, read, linked, session, received } = context;
  const number = await linkOne(context);
  await listed(host, [{ id: number, name: "Shop", phone: "+15550100505", status: { state: "connected" } }]);
  await host.stop();
  host.start();
  await listed(host, [{ id: number, status: { state: "connected" } }]);

  await host.stop();
  const wa = join(context.dataDir, "wa"), config = openNumbersConfig(wa);
  const holders: WaHolder[] = [{ id: "b1", kind: "bot", role: "answers", scope: "all" }, { id: "b2", kind: "bot", role: "answers", scope: "all" }];
  const kept = { holders, rules: [{ holder: "b2", mentions: ["invoice"] }, { holder: "b1", from: [ANN] }], groups: "never" as const, privateChats: ["1555010003@s.whatsapp.net"], dailyLimit: 7 };
  config.write({ numbers: [{ id: number, name: "Shop", ...kept }] });
  const inStore = <T>(read: (chats: ChatStore) => T): T => { const chats = openChatStore({ dir: wa }); try { return read(chats); } finally { chats.close(); } };
  inStore((chats) => {
    chats.store(number, { chat: ANN, id: "A1", sender: ANN, from_me: false, at: Date.now(), kind: "text", text: "hello" }, "history");
    chats.delivery.setOwner(number, ANN, "b2", Date.now());
  });
  session({});
  host.start();
  await listed(host, [{ id: number, phone: "+15550100505", status: { state: "signed_out" } }]);

  // Another phone does not get the bot and the chats of this number.
  const wrong = begun(host.links()!.start(ME, { method: "qr", number }));
  await until(() => read(wrong), { phase: "code" });
  linked("15550100506@s.whatsapp.net");
  await until(() => read(wrong), { phase: "ended", reason: "other_phone" });
  context.phoneAway();
  await listed(host, [{ id: number, phone: "+15550100505", status: { state: "signed_out" } }]);
  await expect.poll(() => received().at(-1), { timeout: hostTimeout(5_000) }).toBe("logout");

  const again = begun(host.links()!.start(ME, { method: "qr", number }));
  await until(() => read(again), { phase: "code" });
  linked();
  await until(() => read(again), { phase: "linked", number });
  await listed(host, [{ id: number, name: "Shop", status: { state: "connected" }, holders: [{ id: "b1" }, { id: "b2" }] }]);
  expect(context.logged).toEqual(["a number was linked with another phone, so it is signed out"]);
  await host.stop();
  expect(config.number(number)).toMatchObject(kept);
  expect(inStore((chats) => ({ owner: chats.delivery.chat(number, ANN).owner?.bot, messages: chats.messages(number, ANN).map(({ id }) => id) }))).toEqual({ owner: "b2", messages: ["A1"] });
}, hostTimeout(40_000));

it("does not link one phone twice", async () => {
  const context = setup([codes]);
  const number = await linkOne(context);
  const second = begun(context.host.links()!.start(ME, { method: "qr" }));
  await until(() => context.read(second), { phase: "code" });
  context.linked("15550100505:9@s.whatsapp.net");
  await until(() => context.read(second), { phase: "ended", reason: "already_linked", name: "Shop" });
  await expect.poll(context.removals, { timeout: hostTimeout(5_000) }).toEqual([]);
  await listed(context.host, [{ id: number, status: { state: "connected" } }]);
  expect(context.numbers()).toHaveLength(1);
}, hostTimeout(20_000));

it("AC-43: removes a number with its record and its rows, and signs its device out", async () => {
  const context = setup([codes]);
  const { host, dataDir, received } = context;
  const gone = await linkOne(context), kept = await linkOne(context, "15550100506@s.whatsapp.net");
  expect(host.numbers()!.remove(gone)).toBe("removed");
  expect(host.numbers()!.remove(gone)).toBe("no_number");
  expect(host.numbers()!.list()).toMatchObject([{ id: kept }]);
  await expect.poll(context.removals, { timeout: hostTimeout(5_000) }).toEqual([]);
  await expect.poll(() => received().at(-1), { timeout: hostTimeout(5_000) }).toBe("logout");
  await host.stop();
  for (const name of readdirSync(join(dataDir, "wa"), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())) {
    const content = readFileSync(join(name.parentPath, name.name), "latin1");
    for (const secret of [gone, "15550100505"]) expect(content.includes(secret), `${name.name} ${secret}`).toBe(false);
  }
  host.start();
  await listed(host, [{ id: kept, status: { state: "connected" } }]);
}, hostTimeout(40_000));
