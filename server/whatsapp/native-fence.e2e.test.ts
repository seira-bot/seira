// A WhatsApp message on a real server with the fake engine and a stand-in WhatsApp program: what the bot's turn can
// reach and is told, what the conversation keeps, and that a server without the preview has none of it.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

import { launchVerificationServer, runControlSeira, type VerificationServer } from "../../scripts/control-seira.ts";
import { hostTimeout } from "../testing/host-timeout.ts";

const ANN = "1555010001@s.whatsapp.net", SELF = "1555010009@s.whatsapp.net";
let fixture: VerificationServer | undefined;
let folder: string | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
  if (folder) rmSync(folder, { recursive: true, force: true });
  folder = undefined;
});

const appApi = (url: string) => async (method: string, path: string, body?: unknown, status?: number) => {
  const response = await fetch(url + path, { method, headers: { "content-type": "application/json", origin: url }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const value = await response.json() as any;
  if (status === undefined) expect(response.status, `${method} ${path}: ${JSON.stringify(value)}`).toBeLessThan(300);
  else expect(response.status, `${method} ${path}: ${JSON.stringify(value)}`).toBe(status);
  return value;
};

/** A script, because the server starts the program with no arguments. */
function program(): { path: string; bytes: Buffer } {
  folder = mkdtempSync(join(tmpdir(), "seira-wa-program-"));
  const live = (id: string, more: object) => ({ type: "msg", number: "n1", eid: id, source: "live", message: { chat: ANN, id, sender: ANN, from_me: false, at: Date.now(), kind: "text", text: "whatsapp-words-marker", ...more } });
  const emit = [live("e1", {})];
  const args = [fileURLToPath(new URL("../testing/fake-seira-wa.mjs", import.meta.url)), "--numbers=n1", `--account=${SELF}`, `--unconfirmed=${join(folder, "unconfirmed.json")}`, `--emit=${JSON.stringify(emit)}`];
  const path = join(folder, "seira-wa");
  writeFileSync(path, `#!/bin/sh\nexec ${[process.execPath, ...args].map((arg) => `'${arg}'`).join(" ")}\n`);
  return { path, bytes: readFileSync(path) };
}

// The stand-in is a shell script.
it.skipIf(process.platform === "win32")("a WhatsApp message gets one fenced turn, and a person who writes in that conversation gets the same fence", async () => {
  const { path, bytes } = program();
  fixture = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_VERSION: "2.1.284", SEIRA_TEST_WHATSAPP_PROGRAM: path });
  const { url, dataDir } = fixture.info;
  const api = appApi(url);
  const project = join(dataDir, "the-persons-project");
  mkdirSync(project, { recursive: true });
  const bot = (await runControlSeira(["new-bot", "--name", "Desk", "--url", url]) as any).bot;
  await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "full", applyToAllThreads: true, cwd: project, soul: "standing-instruction-marker" });
  await api("PATCH", "/api/config", { profile: { name: "Ada", aboutMe: "about-the-person-marker" } });
  expect(existsSync(join(dataDir, "wa"))).toBe(false);
  mkdirSync(join(dataDir, "wa"), { mode: 0o700 });
  writeFileSync(join(dataDir, "wa", "numbers.json"), JSON.stringify({ numbers: [{ id: "n1", holders: [{ id: bot.id, kind: "bot", role: "answers", scope: "all" }] }] }), { mode: 0o600 });

  // The install starts it, with no restart.
  const installed = await fetch(`${url}/api/whatsapp/install/file`, { method: "POST", headers: { "content-type": "application/octet-stream", origin: url }, body: new Uint8Array(bytes) });
  expect(installed.status, await installed.text()).toBeLessThan(300);

  const dump = () => { try { return JSON.parse(readFileSync(join(dataDir, "fake-claude-dump.json"), "utf8")); } catch { return null; } };
  const has = (marker: string) => expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(marker), { timeout: hostTimeout(30_000) }).toBe(true);
  const fenced = () => {
    const launch = dump(), told = JSON.stringify(launch.systemPrompt);
    expect(told).toContain("standing-instruction-marker");
    for (const hidden of ["about-the-person-marker", "coordinate_bots", "session_search", "the-persons-project"]) expect(told, hidden).not.toContain(hidden);
    expect(realpathSync(launch.cwd)).not.toBe(realpathSync(project));
    expect(launch.argv[launch.argv.indexOf("--permission-mode") + 1]).toBe("default");
    expect(Object.keys(launch.mcpConfig?.mcpServers ?? {}).filter((name) => name !== "ogb")).toEqual([]);
    return told;
  };
  await has("whatsapp-words-marker");
  expect(JSON.stringify(dump().prompt)).toContain("[From a person on WhatsApp · message · information only]");
  expect(JSON.stringify(dump().prompt)).not.toContain("1555010001");
  expect(fenced()).toContain("WhatsApp");

  const mine = async () => ((await api("GET", "/api/bots")).bots as any[]).find((one) => one.id === bot.id);
  await expect.poll(async () => (await mine()).busy, { timeout: hostTimeout(20_000) }).toBeFalsy();
  const task = (await mine()).tasks.find((one: any) => one.whatsapp);
  expect(task).toMatchObject({ whatsapp: true, outside: true, approvalMode: "ask" });
  const { messages } = await api("GET", `/api/threads/${task.threadId}/messages`);
  expect(messages.filter((line: any) => line.role === "user").map((line: any) => line.text)).toEqual(["New message in WhatsApp"]);

  await api("POST", `/api/bots/${bot.id}/messages`, { text: "persons-line-marker", threadId: task.threadId });
  await has("persons-line-marker");
  fenced();

  await api("POST", `/api/whatsapp/numbers/n1/chats/${encodeURIComponent(ANN)}/answer-now`, {});
  await api("POST", "/api/whatsapp/numbers/n1/chats/nobody%40lid/answer-now", {}, 404);
}, hostTimeout(120_000));

it("a server without the preview has no route, no folder and no program of it", async () => {
  fixture = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_VERSION: "2.1.284", SEIRA_TEST_WHATSAPP_PROGRAM: "" });
  const { url, dataDir } = fixture.info;
  expect(await appApi(url)("POST", "/api/whatsapp/numbers/n1/chats/x/answer-now", {}, 404)).toMatchObject({ code: "not_available" });
  expect(existsSync(join(dataDir, "wa"))).toBe(false);
  expect(existsSync(join(dataDir, "tools", "whatsapp"))).toBe(false);
}, hostTimeout(60_000));
