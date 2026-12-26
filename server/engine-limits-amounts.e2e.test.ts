import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlSeira, verificationServerArgs, verificationServerEnvironment } from "../scripts/control-seira.ts";
import { SessionRegistry } from "./sessions.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CAPABILITY_KEY = "engine-limits-capability";
/** Answers Claude's usage request in the server's own process, so nothing leaves this computer. */
const USAGE_STUB = `
const real = globalThis.fetch;
const spend = { enabled: true, used: { amount_minor: 4631, currency: "USD", exponent: 2 }, limit: { amount_minor: 50000, currency: "USD", exponent: 2 } };
globalThis.fetch = (url, init) => String(url) === "https://api.anthropic.com/api/oauth/usage"
  ? Promise.resolve(new Response(JSON.stringify({ five_hour: null, seven_day: null, spend }))) : real(url, init);
`;

it("gives a bot the amounts of a monthly spend only while nobody else can reach the server", async () => {
  const dir = mkdtempSync(join(tmpdir(), "engine-limits-"));
  const stub = join(dir, "usage-stub.mjs"), login = join(dir, "claude");
  writeFileSync(stub, USAGE_STUB);
  mkdirSync(login);
  writeFileSync(join(login, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "engine-limits-fixture" } }));
  const parentEnv = { ...process.env, SEIRA_TEST_INTERNAL_CAPABILITY_KEY: CAPABILITY_KEY };
  const fixture = await launchVerificationServer(parentEnv);
  const { url, dataDir } = fixture.info;
  let server: ChildProcess = fixture.child;
  const restart = async ({ members = [], chatOnlySession = false }: { members?: string[]; chatOnlySession?: boolean } = {}) => {
    await waitForExit(server, { signal: "SIGTERM" });
    if (chatOnlySession) {
      const registry = new SessionRegistry({ file: join(dataDir, "sessions.json") });
      registry.issue({ label: "Kitchen tablet", scopes: ["client"] });
      registry.close();
    }
    const configPath = join(dataDir, "config.json");
    writeFileSync(configPath, JSON.stringify({ ...JSON.parse(readFileSync(configPath, "utf8")), signIn: { admins: [], members } }));
    const env = { ...verificationServerEnvironment(parentEnv, dataDir, Number(new URL(url).port)), CLAUDE_CONFIG_DIR: login, NODE_OPTIONS: `--import=${pathToFileURL(stub).href}` };
    const log = openSync(fixture.info.logPath, "a", 0o600);
    server = spawn(process.execPath, verificationServerArgs(env), { cwd: ROOT, env, stdio: ["ignore", log, log] });
    closeSync(log);
    await expect.poll(async () => {
      try { return (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
    }, { timeout: hostTimeout(30_000) }).toBe(true);
  };
  try {
    const { id } = (await runControlSeira(["new-bot", "--name", "Scout", "--url", url]) as { bot: { id: string } }).bot;
    const { bots } = await (await fetch(`${url}/api/bots`)).json() as { bots: { id: string; threadId: string }[] };
    const bot = bots.find((candidate) => candidate.id === id)!;
    const monthlySpend = async () => {
      const minted = await fetch(`${url}/api/testing/internal-capability`, { method: "POST", headers: { "content-type": "application/json", "x-seira-test-capability": CAPABILITY_KEY }, body: JSON.stringify({ botId: bot.id, threadId: bot.threadId }) });
      const { token } = await minted.json() as { token: string };
      const answer = await fetch(`${url}/api/internal/engine-limits`, { headers: { authorization: `Bearer ${token}` } });
      const { text } = await answer.json() as { text: string };
      return (JSON.parse(text) as { accounts: { engine: string; amounts?: string; windows: { name: string }[] }[] }).accounts.find((account) => account.windows.some((window) => window.name === "Monthly spend"));
    };
    const read = async () => {
      await expect.poll(monthlySpend, { timeout: hostTimeout(30_000) }).toBeTruthy();
      return monthlySpend();
    };

    await restart();
    const alone = await read();
    expect(alone!.windows).toEqual([{ name: "Monthly spend", usedPercent: 9.3, resetsAt: null, used: 46.31, limit: 500, unit: "USD" }]);
    expect(alone).not.toHaveProperty("amounts");

    // A chat-only sign-in reads chats too, also with nobody on the member list.
    for (const reached of [{ chatOnlySession: true }, { members: ["member@example.test"] }]) {
      await restart(reached);
      const shared = await read();
      expect(shared!.windows).toEqual([{ name: "Monthly spend", usedPercent: 9.3, resetsAt: null }]);
      expect(shared!.amounts).toContain("other people");
    }
  } finally {
    await waitForExit(server, { signal: "SIGTERM" });
    await fixture.close();
    await removeTempDir(dir);
  }
}, hostTimeout(120_000));
