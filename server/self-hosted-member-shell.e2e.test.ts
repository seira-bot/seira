import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, mkdtempSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlSeira, verificationServerArgs, verificationServerEnvironment } from "../scripts/control-seira.ts";
import { SessionRegistry } from "./sessions.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MEMBER = "member@example.test";
const CAPABILITY_KEY = "self-hosted-member-capability";

it("runs a member's conversation on a shared self-hosted server without a shell", async () => {
  const dumps = mkdtempSync(join(tmpdir(), "self-hosted-member-"));
  const parentEnv = { ...process.env, FAKE_CLAUDE_VERSION: "2.1.284", FAKE_CLAUDE_DUMP_DIR: dumps, SEIRA_TEST_INTERNAL_CAPABILITY_KEY: CAPABILITY_KEY };
  const fixture = await launchVerificationServer(parentEnv);
  const { url, dataDir } = fixture.info;
  let server: ChildProcess = fixture.child;
  let restarted = false;
  try {
    const bot = (await runControlSeira(["new-bot", "--name", "Scout", "--url", url]) as any).bot as { id: string };
    const peer = (await runControlSeira(["new-bot", "--name", "Peer", "--url", url]) as any).bot as { id: string };
    await waitForExit(server, { signal: "SIGTERM" });
    const configPath = join(dataDir, "config.json");
    writeFileSync(configPath, JSON.stringify({ ...JSON.parse(readFileSync(configPath, "utf8")), signIn: { admins: [], members: [MEMBER], trusted: ["gone@example.test"] } }, null, 2));
    const registry = new SessionRegistry({ file: join(dataDir, "sessions.json"), emailScopes: () => ["client"] });
    const token = registry.issue({ label: MEMBER, email: MEMBER, scopes: ["client"] }).token;
    registry.close();
    const env = verificationServerEnvironment(parentEnv, dataDir, Number(new URL(url).port));
    const log = openSync(fixture.info.logPath, "a", 0o600);
    server = spawn(process.execPath, verificationServerArgs(env), { cwd: ROOT, env, stdio: ["ignore", log, log] });
    restarted = true;
    closeSync(log);
    await expect.poll(async () => {
      try { return (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
    }, { timeout: hostTimeout(30_000) }).toBe(true);
    // Trust saved for someone no longer on the users list is gone once the server has started.
    expect(JSON.parse(readFileSync(configPath, "utf8")).signIn.trusted).toEqual([]);

    const api = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(url + path, { method, headers: { "content-type": "application/json", origin: url, authorization: `Bearer ${token}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const result = await response.json() as any;
      expect(response.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
      return result;
    };
    const turnArgv = async (threadId: string) => {
      const text = `hello ${randomUUID()}`;
      await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId });
      let argv: string[] = [];
      await expect.poll(() => {
        const turns = readdirSync(dumps).filter((name) => name.endsWith(".json")).map((name) => JSON.parse(readFileSync(join(dumps, name), "utf8")) as { argv: string[]; prompt?: unknown });
        argv = turns.find((turn) => JSON.stringify(turn.prompt ?? "").includes(text))?.argv ?? [];
        return argv.length > 0;
      }, { timeout: hostTimeout(30_000) }).toBe(true);
      return argv;
    };
    const confinedTurn = async (threadId: string) => {
      const argv = await turnArgv(threadId);
      expect(argv).toContain("--restricted");
      expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("default");
      expect(argv[argv.indexOf("--tools") + 1]).not.toMatch(/Bash/);
      expect(argv).toContain("--strict-mcp-config");
    };
    // Their first line in the owner's own conversation already runs without a shell.
    const mainThread = (await api("GET", "/api/bots")).bots.find((candidate: any) => candidate.id === bot.id).threadId as string;
    await confinedTurn(mainThread);
    await confinedTurn(((await api("POST", `/api/bots/${bot.id}/tasks`, { title: "member" })).task as { threadId: string }).threadId);

    // The admin writes last in the conversation the member wrote in; work it hands on still opens confined.
    const owner = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const response = await fetch(url + path, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() as any };
    };
    expect((await owner("POST", `/api/bots/${bot.id}/messages`, { text: "carry on", threadId: mainThread })).status).toBe(202);
    // A capability minted while that turn runs ends with it, so mint once the turn is over.
    await expect.poll(async () => {
      const started = readdirSync(dumps).some((name) => name.endsWith(".json") && readFileSync(join(dumps, name), "utf8").includes("carry on"));
      return started && !(await owner("GET", "/api/bots")).body.bots.find((candidate: any) => candidate.id === bot.id).busy;
    }, { timeout: hostTimeout(30_000) }).toBe(true);
    const capability = async (botId: string, threadId: string) =>
      (await owner("POST", "/api/testing/internal-capability", { botId, threadId }, { "x-seira-test-capability": CAPABILITY_KEY })).body.token as string;
    const before = new Set(((await owner("GET", "/api/bots")).body.bots.find((candidate: any) => candidate.id === peer.id).tasks as { threadId: string }[]).map((task) => task.threadId));
    const handed = await owner("POST", "/api/internal/coordinate-bots", { botIds: [peer.id], message: "Please check this.", reply: "none", thread: "new" },
      { authorization: `Bearer ${await capability(bot.id, mainThread)}` });
    expect(handed.status, JSON.stringify(handed.body)).toBe(200);
    let opened: string | undefined;
    await expect.poll(async () => {
      opened = ((await owner("GET", "/api/bots")).body.bots.find((candidate: any) => candidate.id === peer.id).tasks as { threadId: string }[])
        .map((task) => task.threadId).find((threadId) => !before.has(threadId));
      return opened;
    }, { timeout: hostTimeout(15_000) }).toBeTruthy();
    const proposed = await owner("POST", "/api/internal/profile-requests", { fromBotId: peer.id, fromThreadId: opened, changes: { title: "Scout" }, reason: "asked" },
      { authorization: `Bearer ${await capability(peer.id, opened!)}` });
    expect(proposed.body.state, JSON.stringify(proposed.body)).toBe("pending");

    // An admin always allows the member: Settings reads the trust back, the member does not, and their next conversation keeps the bot's level.
    expect((await owner("PUT", "/api/config", { signIn: { trusted: [MEMBER] } })).status).toBe(200);
    expect((await owner("GET", "/api/config")).body.signIn.trusted).toEqual([MEMBER]);
    expect((await api("GET", "/api/config")).signIn.trusted).toBeUndefined();
    const trustedThread = ((await api("POST", `/api/bots/${bot.id}/tasks`, { title: "trusted" })).task as { threadId: string }).threadId;
    expect(await turnArgv(trustedThread)).not.toContain("--restricted");
    expect((await owner("PUT", "/api/config", { signIn: { trusted: [] } })).status).toBe(200);
    expect((await owner("GET", "/api/config")).body.signIn.trusted).toEqual([]);
    await confinedTurn(trustedThread);
  } finally {
    if (restarted) await waitForExit(server, { signal: "SIGTERM" });
    await fixture.close();
    await removeTempDir(dumps);
  }
}, hostTimeout(120_000));
