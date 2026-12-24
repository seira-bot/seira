// What a real server keeps of WhatsApp on disk and in its log: a chat in Keep private, the words and people of every
// chat, and the file modes. The WhatsApp program is a stand-in.
import { chatId } from "./agent-tools.ts";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";

import { runControlSeira } from "../../scripts/control-seira.ts";
import { hostTimeout } from "../testing/host-timeout.ts";
import { launchRestartableServer, type RestartableServer } from "../testing/restartable-server.ts";

const SELF = "1555010009@s.whatsapp.net", OPEN = "1555010001@s.whatsapp.net", PRIVATE = "1555010002@s.whatsapp.net", PRIVATE_GROUP = "120363000000000002@g.us";

let folder: string | undefined;
let server: RestartableServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
  vi.unstubAllEnvs();
  if (folder) rmSync(folder, { recursive: true, force: true });
  folder = undefined;
});

const message = (chat: string, id: string, more: object = {}) => ({ chat, id, sender: chat.endsWith("@g.us") ? OPEN : chat, from_me: false, at: Date.now(), kind: "text", text: `open-words-${id}`, ...more });
const live = (chat: string, id: string, more: object = {}) => ({ type: "msg", number: "n1", eid: `e-${id}`, source: "live", message: message(chat, id, more) });

/** Each of them has its own marker, so a failure names what was kept. */
const EVENTS = [
  live(PRIVATE, "P1", { text: "private-text-marker" }),
  live(PRIVATE, "P2", { kind: "document", text: "private-caption-marker", media: { mime: "text/plain", name: "private-file-marker.txt", size: 3, sha256: "a".repeat(64), ref: "private-ref-marker" } }),
  live(PRIVATE, "P1", { text: "private-edit-marker", change: "edit" }),
  { type: "reaction", number: "n1", eid: "e-R1", chat: PRIVATE, message: "P1", sender: PRIVATE, emoji: "private-emoji", at: Date.now() },
  { type: "group", number: "n1", chat: PRIVATE_GROUP, kind: "group", admins_only: false, members: [{ member: "1555010033@s.whatsapp.net", role: "member" }] },
  live(PRIVATE_GROUP, "G1", { text: "private-group-marker" }),
  { type: "history", number: "n1", eid: "e-H1", messages: [message(PRIVATE, "H1", { text: "private-history-marker" }), message(OPEN, "H2")], last: true },
  live(OPEN, "A1", { text: "open-words-marker" }),
].map((event, index) => ("message" in event && typeof event.message === "object" ? { ...event, eid: `e${index}` } : event));

const PRIVATE_MARKERS = ["private-text-marker", "private-caption-marker", "private-file-marker", "private-ref-marker", "private-edit-marker", "private-emoji", "private-group-marker", "private-history-marker", "1555010033"];

const filesOf = (dir: string) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
/** Empty for a temporary file that is gone by now. */
const bytesOf = (file: string): Buffer => { try { return readFileSync(file); } catch { return Buffer.alloc(0); } };

// The stand-in is a shell script, and Windows has no file modes.
it.skipIf(process.platform === "win32")("keeps nothing of a chat in Keep private on disk, no words or people in the log, and every file for its owner only (AC-25, AC-31, AC-46)", async () => {
  folder = mkdtempSync(join(tmpdir(), "seira-wa-privacy-"));
  const received = join(folder, "received.jsonl"), unconfirmed = join(folder, "unconfirmed.json"), pid = join(folder, "pid"), program = join(folder, "seira-wa");
  writeFileSync(unconfirmed, JSON.stringify(EVENTS));
  const args = [fileURLToPath(new URL("../testing/fake-seira-wa.mjs", import.meta.url)), "--numbers=n1", `--account=${SELF}`, `--log=${received}`, `--unconfirmed=${unconfirmed}`];
  writeFileSync(program, `#!/bin/sh\necho $$ > '${pid}'\nexec ${[process.execPath, ...args].map((arg) => `'${arg}'`).join(" ")}\n`);
  for (const [name, value] of Object.entries({ FAKE_CLAUDE_VERSION: "2.1.284", SEIRA_TEST_WHATSAPP_PROGRAM: program })) vi.stubEnv(name, value);

  server = await launchRestartableServer();
  const { url, dataDir, logPath } = server, wa = join(dataDir, "wa");
  const post = (path: string, body: string | Uint8Array<ArrayBuffer>, type = "application/json") => fetch(url + path, { method: "POST", headers: { "content-type": type, origin: url }, body });
  const bot = (await runControlSeira(["new-bot", "--name", "Desk", "--url", url]) as any).bot;
  // Open modes, as an earlier umask can leave them.
  mkdirSync(join(wa, "media"), { recursive: true, mode: 0o755 });
  writeFileSync(join(wa, "chats.db"), "", { mode: 0o644 });
  writeFileSync(join(wa, "numbers.json"), JSON.stringify({ numbers: [{ id: "n1", holders: [{ id: bot.id, kind: "bot", role: "answers", scope: "all" }], privateChats: [PRIVATE, PRIVATE_GROUP] }] }), { mode: 0o600 });
  expect((await post("/api/whatsapp/install/file", new Uint8Array(readFileSync(program)), "application/octet-stream")).status).toBeLessThan(300);

  const stored = () => bytesOf(received).toString().trim().split("\n").filter(Boolean).map((row) => JSON.parse(row) as { type: string; outcome?: string }).filter(({ type }) => type === "stored");
  const acknowledged = EVENTS.filter((event) => "eid" in event).length;
  await expect.poll(() => stored().length, { timeout: hostTimeout(30_000) }).toBe(acknowledged);
  expect(stored().filter(({ outcome }) => outcome === "failed")).toEqual([]);
  const busy = async () => ((await (await fetch(`${url}/api/bots`)).json()) as any).bots.find((one: any) => one.id === bot.id);
  await expect.poll(async () => (await busy()).tasks.some((task: any) => task.whatsapp), { timeout: hostTimeout(30_000) }).toBe(true);
  await expect.poll(async () => (await busy()).busy, { timeout: hostTimeout(30_000) }).toBeFalsy();

  // The write-ahead log is still there, so this also finds what was written and taken back.
  const holding = (marker: string, files = filesOf(dataDir)) => files.filter((file) => bytesOf(file).includes(marker)).map((file) => file.slice(dataDir.length + 1));
  expect(holding("open-words-marker").some((file) => file.startsWith("wa/chats.db"))).toBe(true);
  for (const marker of PRIVATE_MARKERS) expect(holding(marker), marker).toEqual([]);

  expect(statSync(wa).mode & 0o777).toBe(0o700);
  expect(statSync(join(wa, "media")).mode & 0o777).toBe(0o700);
  /** The files in `wa/` that others can read, and all of them. */
  const modes = () => { const files = filesOf(wa).map((file) => file.slice(wa.length + 1)); return { open: files.filter((file) => (statSync(join(wa, file)).mode & 0o777) !== 0o600), files }; };
  expect(modes()).toEqual({ open: [], files: expect.arrayContaining(["chats.db", "chats.db-wal", "chats.db-shm", "numbers.json"]) });

  // The faults that write to the log: a program that is killed, a tool that is refused, a wrong address and a removal.
  const first = Number(readFileSync(pid, "utf8"));
  process.kill(first, "SIGKILL");
  await expect.poll(() => Number(bytesOf(pid).toString()), { timeout: hostTimeout(15_000) }).not.toBe(first);
  await post(`/api/whatsapp/numbers/n1/chats/${chatId("n1", OPEN)}/messages/1/unsend`, "{}");
  await post(`/api/whatsapp/numbers/n1/chats/${chatId("n1", PRIVATE)}/answer-now`, "{}");
  expect((await fetch(`${url}/api/whatsapp/numbers/n1`, { method: "DELETE", headers: { "content-type": "application/json", origin: url }, body: "{}" })).status).toBeLessThan(300);
  await server.stop();
  expect(modes()).toEqual({ open: [], files: expect.arrayContaining(["chats.db", "numbers.json", "removals.json"]) });

  const log = readFileSync(logPath, "utf8");
  expect(log).not.toBe("");
  for (const marker of [...PRIVATE_MARKERS, "open-words", "1555010001", "1555010002", "1555010009", "120363000000000002"]) expect(log.includes(marker), marker).toBe(false);
}, hostTimeout(120_000));
