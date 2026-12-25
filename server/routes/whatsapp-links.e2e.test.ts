// A number that is linked on a real server with a stand-in WhatsApp program: who gets the codes, what a cancel and a
// restart leave behind, and that no code reaches the disk, the log or the other
// open windows. The phone number is only in the private database of the chats.
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";

import { hostTimeout } from "../testing/host-timeout.ts";
import { receivedFrames } from "../testing/fake-seira-wa-log.ts";
import { launchRestartableServer, type RestartableServer } from "../testing/restartable-server.ts";

const LINKS = "/api/whatsapp/links";
const PHONE = "+15550100505";
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
  vi.unstubAllEnvs();
});

/** Starts a server and installs a program whose links give `codes` and end well when `linked()` ran. */
async function launch(codes: [string, number][]) {
  const folder = mkdtempSync(join(tmpdir(), "seira-wa-links-api-"));
  cleanup.push(() => rmSync(folder, { recursive: true, force: true }));
  const phone = join(folder, "phone-linked"), received = join(folder, "received.jsonl"), program = join(folder, "seira-wa");
  const args = [fileURLToPath(new URL("../testing/fake-seira-wa.mjs", import.meta.url)), "--account=15550100505@s.whatsapp.net", `--link-codes=${JSON.stringify(codes)}`, `--link-when=${phone}`, `--log=${received}`];
  // A script, because the server starts the program with no arguments. The codes are in a second one, because the server
  // copies the first one to its data folder.
  writeFileSync(join(folder, "run"), `exec ${[process.execPath, ...args].map((arg) => `'${arg}'`).join(" ")}\n`);
  writeFileSync(program, `#!/bin/sh\nexec /bin/sh '${join(folder, "run")}'\n`);
  for (const [name, value] of Object.entries({ FAKE_CLAUDE_VERSION: "2.1.284", SEIRA_TEST_WHATSAPP_PROGRAM: program })) vi.stubEnv(name, value);
  const server: RestartableServer = await launchRestartableServer();
  cleanup.push(() => server.close());
  const { url, dataDir } = server;
  const installed = await fetch(`${url}/api/whatsapp/install/file`, { method: "POST", headers: { "content-type": "application/octet-stream", origin: url }, body: new Uint8Array(readFileSync(program)) });
  expect(installed.status, await installed.text()).toBeLessThan(300);
  const call = async (method: string, path: string, body?: unknown, token?: string) => {
    const response = await fetch(url + path, { method, headers: { "content-type": "application/json", origin: url, ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as any };
  };
  const pair = async (scopes: string[]) => {
    const { body: { code } } = await call("POST", "/api/auth/pairing", { label: "Device", scopes });
    return (await call("POST", "/api/auth/pair", { code })).body.token as string;
  };
  const until = (id: string, wanted: object, token?: string) => expect.poll(async () => (await call("GET", `${LINKS}/${id}`, undefined, token)).body, { timeout: hostTimeout(15_000), interval: 50 }).toMatchObject(wanted);
  const wa = (name: string) => { try { return JSON.parse(readFileSync(join(dataDir, "wa", name), "utf8")).numbers as unknown[]; } catch { return []; } };
  return {
    server, call, pair, until, linked: () => writeFileSync(phone, ""), numbers: () => wa("numbers.json"), removals: () => wa("removals.json"),
    commands: () => receivedFrames(received).map((row) => row.type).filter((type) => type !== "numbers"),
    /** Every byte that the server wrote, its log included. */
    written: (skip = /$^/) => [server.logPath, ...readdirSync(dataDir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)).filter((file) => !skip.test(file))]
      .map((file) => { try { return readFileSync(file, "latin1"); } catch { return ""; } }).join("\n"),
  };
}

// The stand-in is a shell script.
it.skipIf(process.platform === "win32")("links a number for the person who asked, and gives nobody else its code", async () => {
  const { server, call, pair, until, linked, numbers, removals, commands, written } = await launch([["K7QD-2PXM", 120]]);
  const [other, member] = [await pair(["admin", "client"]), await pair(["client"])];
  const stop = new AbortController();
  cleanup.push(() => stop.abort());
  let events = "";
  const stream = await fetch(`${server.url}/api/events`, { headers: { authorization: `Bearer ${other}`, origin: server.url }, signal: stop.signal });
  expect(stream.status).toBe(200);
  void (async () => { for await (const chunk of stream.body!) events += Buffer.from(chunk).toString("utf8"); })().catch(() => {});

  const started = await call("POST", LINKS, { method: "code", phone: PHONE });
  expect(started.status).toBe(201);
  const { id } = started.body;
  await until(id, { phase: "code", method: "code", code: "K7QD-2PXM" });

  expect(await call("GET", `${LINKS}/${id}`, undefined, other)).toMatchObject({ status: 404, body: { code: "no_link" } });
  expect(await call("DELETE", `${LINKS}/${id}`, {}, other)).toMatchObject({ status: 404 });
  expect((await call("GET", `${LINKS}/${id}`, undefined, member)).status).toBe(403);
  expect((await call("POST", LINKS, { method: "qr" }, member)).status).toBe(403);
  // The second person links another number at the same time.
  const second = await call("POST", LINKS, { method: "qr" }, other);
  await until(second.body.id, { phase: "code", method: "qr" }, other);
  expect((await call("GET", `${LINKS}/${second.body.id}`)).status).toBe(404);
  expect((await call("DELETE", `${LINKS}/${second.body.id}`, {}, other)).status).toBe(200);

  linked();
  await until(id, { phase: "linked", phone: PHONE });
  const { number } = (await call("GET", `${LINKS}/${id}`)).body;
  expect(numbers()).toMatchObject([{ id: number, holders: [] }]);
  const bot = (await call("GET", "/api/bots")).body.bots[0] ?? (await call("POST", "/api/bots")).body.bot;
  expect(await call("PUT", `/api/whatsapp/numbers/${number}/setup`, { name: "Corner shop", holder: { kind: "bot", id: "gone", scope: "all" } })).toMatchObject({ status: 409, body: { code: "no_holder" } });
  expect((await call("PUT", `/api/whatsapp/numbers/${number}/setup`, { name: "Corner shop", holder: { kind: "bot", id: bot.id, scope: "new" } })).status).toBe(200);
  expect(numbers()).toMatchObject([{ id: number, name: "Corner shop", holders: [{ id: bot.id, kind: "bot", role: "answers", scope: "new" }] }]);

  expect(events.length).toBeGreaterThan(0);
  const phoneNumber = PHONE.slice(1);
  expect((await call("GET", "/api/whatsapp/numbers", undefined, member)).status).toBe(403);
  expect((await call("DELETE", `/api/whatsapp/numbers/${number}`, {}, member)).status).toBe(403);
  expect((await call("GET", "/api/whatsapp/numbers")).body).toMatchObject({ numbers: [{ id: number, name: "Corner shop", phone: PHONE, status: { state: "connected" } }] });
  expect((await call("PATCH", `/api/whatsapp/numbers/${number}`, { name: "Night desk" })).status).toBe(200);
  expect(numbers()).toMatchObject([{ id: number, name: "Night desk" }]);
  const holders = `/api/whatsapp/numbers/${number}/holders`, holder = { kind: "bot", id: bot.id, role: "read", scope: "all" };
  expect((await call("POST", holders, { action: "change", ...holder }, member)).status).toBe(403);
  expect((await call("PATCH", `/api/whatsapp/numbers/${number}`, { groups: "never" }, member)).status).toBe(403);
  expect((await call("POST", `/api/whatsapp/numbers/${number}/chats/c_${"0".repeat(20)}/private`, { on: true }, member)).status).toBe(403);
  expect(await call("POST", holders, { action: "add", ...holder })).toMatchObject({ status: 409, body: { code: "taken" } });
  const rules = `/api/whatsapp/numbers/${number}/rules`, rule = { action: "add", holder: bot.id, mentions: ["Mandolin"] };
  expect((await call("POST", rules, rule, member)).status).toBe(403);
  expect((await call("GET", `/api/whatsapp/numbers/${number}/connection`, undefined, member)).status).toBe(403);
  expect(await call("POST", rules, { ...rule, holder: "gone" })).toMatchObject({ status: 409, body: { code: "no_holder" } });
  expect((await call("POST", rules, rule)).status).toBe(200);
  expect((await call("GET", "/api/whatsapp/numbers")).body.numbers[0].rules).toEqual([{ id: expect.stringMatching(/^r_/), holder: bot.id, mentions: ["Mandolin"] }]);
  expect((await call("GET", `/api/whatsapp/numbers/${number}/connection`)).body).toEqual({ lastSeenAt: expect.any(Number), storageBytes: expect.any(Number), downloadedBytes: expect.any(Number) });
  // Two changes at the same time both stay.
  const both = await Promise.all([call("POST", holders, { action: "change", ...holder }), call("PATCH", `/api/whatsapp/numbers/${number}`, { groups: "never", dailyLimit: 5 })]);
  expect(both.map(({ status }) => status)).toEqual([200, 200]);
  expect(numbers()).toMatchObject([{ name: "Night desk", groups: "never", dailyLimit: 5, holders: [{ id: bot.id, role: "read", scope: "all" }] }]);
  expect(await call("POST", `/api/whatsapp/numbers/${number}/chats/c_${"0".repeat(20)}/private`, { on: true })).toMatchObject({ status: 404, body: { code: "no_chat" } });

  // With Can read only, the bot answers nothing.
  expect((await call("GET", "/api/whatsapp/numbers")).body.numbers[0].rules).toMatchObject([{ holder: bot.id, skipped: true }]);
  expect(written(/numbers\.json$/) + events).not.toContain("Mandolin");

  const everything = written() + events;
  expect(everything).toContain("whatsapp.link");
  expect(everything.includes("K7QD")).toBe(false);
  expect((written(/[\\/]wa[\\/]chats\.db/) + events).includes(phoneNumber)).toBe(false);

  expect((await call("DELETE", `/api/whatsapp/numbers/${number}`, {})).status).toBe(200);
  expect((await call("GET", "/api/whatsapp/numbers")).body).toEqual({ numbers: [] });
  await expect.poll(removals, { timeout: hostTimeout(10_000) }).toEqual([]);
  expect(commands().at(-1)).toBe("logout");
  expect(written().includes(phoneNumber)).toBe(false);
}, hostTimeout(90_000));

it.skipIf(process.platform === "win32")("a cancelled link and a restart in the middle of one leave no number and no linked phone", async () => {
  const { server, call, until, numbers, removals, commands } = await launch([["qr-one", 1], ["qr-two", 120]]);
  const first = (await call("POST", LINKS, { method: "qr" })).body.id;
  await until(first, { phase: "code", code: "qr-one" });
  await until(first, { phase: "code", code: "qr-two" });
  expect((await call("DELETE", `${LINKS}/${first}`, {})).status).toBe(200);
  expect((await call("GET", `${LINKS}/${first}`)).status).toBe(404);
  await expect.poll(removals, { timeout: hostTimeout(10_000) }).toEqual([]);

  const second = (await call("POST", LINKS, { method: "qr" })).body.id;
  await until(second, { phase: "code" });
  expect(removals()).toHaveLength(1);
  await server.stop();
  await server.start();
  expect((await call("GET", `${LINKS}/${second}`)).status).toBe(404);
  await expect.poll(removals, { timeout: hostTimeout(15_000) }).toEqual([]);
  expect(commands().filter((type) => type !== "shutdown")).toEqual(["link_qr", "logout", "link_qr", "logout"]);
  expect(numbers()).toEqual([]);
}, hostTimeout(90_000));
