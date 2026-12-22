// Who may make a bot use a saved Codex reset by itself where several people sign in, against a real server and a fake Codex
// at its limit: a message from anyone but an admin uses none, also on a hosted workspace and also from a user whose chats
// run at the bot's own level. An admin's own message does, and then every conversation that waited carries on.
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlSeira, verificationServerArgs, verificationServerEnvironment } from "../scripts/control-seira.ts";
import { SessionRegistry } from "./sessions.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const ADMIN = "admin@example.test", USER = "user@example.test", codex = { instanceId: "codex", model: "gpt-fake-default" };
const HOSTED = { SEIRA_ADMIN_URL: "https://admin.example.test", SEIRA_ADMIN_WORKSPACE: "fixture", SEIRA_ADMIN_MEMBERSHIP: "local", SEIRA_PUBLIC_URL: "https://fixture.example.test", SEIRA_LICENSE_KEY: "fixture" };

it.each([["a trusted user on a self-hosted server", { trusted: [USER] }, {}], ["a member of a hosted workspace", {}, HOSTED]] as const)("spends none for %s, and one for an admin", async (_name, trust, hosted) => {
  const fixture = await launchVerificationServer({});
  const { dataDir, url, logPath } = fixture.info;
  const resets = join(dataDir, "codex-resets.json"), usage = join(dataDir, "plan-usage.json"), layer = join(dataDir, "layer");
  let server: ChildProcess | undefined;
  try {
    const bot = (await runControlSeira(["new-bot", "--name", "Pepper", "--url", url]) as any).bot as { id: string };
    await waitForExit(fixture.child, { signal: "SIGTERM" });
    const configPath = join(dataDir, "config.json"), config = JSON.parse(readFileSync(configPath, "utf8"));
    config.instances.codex = { driver: "codex", environment: { FAKE_CODEX_RESETS: resets }, config: { cli: fileURLToPath(new URL("./testing/fake-codex-app-server.ts", import.meta.url)) } };
    writeFileSync(configPath, JSON.stringify({ ...config, signIn: { admins: [ADMIN], members: [USER], ...trust }, savedCodexResets: { enabled: true, keep: 0 } }));
    const seconds = Math.floor(Date.now() / 1000);
    writeFileSync(resets, JSON.stringify({ usedPercent: 100, resetsAt: seconds + 3 * 3600, credits: [{ id: "one", resetType: "codexRateLimits", status: "available", grantedAt: seconds, expiresAt: seconds + 5 * 86_400 }] }));
    writeFileSync(usage, JSON.stringify({ providers: [] }));
    mkdirSync(join(layer, "server"), { recursive: true });
    writeFileSync(join(layer, "package.json"), JSON.stringify({ type: "module" }));
    writeFileSync(join(layer, "server", "index.js"), `export const register = () => ({ customer: "Fixture", features: ["admin"], expiresAt: "2099-01-01T00:00:00.000Z" });
export const createWorkspaceAccess = () => ({ handlePublic: async () => false, authorize: async () => null, revalidate: async () => {} });\n`);
    const registry = new SessionRegistry({ file: join(dataDir, "sessions.json"), emailScopes: (email) => email === ADMIN ? ["admin", "client"] : ["client"] });
    const admin = registry.issue({ label: ADMIN, email: ADMIN, scopes: ["admin", "client"] }).token, user = registry.issue({ label: USER, email: USER, scopes: ["client"] }).token;
    registry.close();
    const env = { ...verificationServerEnvironment({}, dataDir, Number(new URL(url).port)), SEIRA_TEST_PLAN_USAGE_FILE: usage, SEIRA_ENTERPRISE_DIR: layer, ...hosted };
    const log = openSync(logPath, "a", 0o600);
    server = spawn(process.execPath, verificationServerArgs(env), { cwd: fileURLToPath(new URL("..", import.meta.url)), env, stdio: ["ignore", log, log] });
    closeSync(log);
    await expect.poll(async () => { try { return (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; } }, { timeout: hostTimeout(30_000) }).toBe(true);

    const api = async (token: string, method: string, path: string, body?: unknown): Promise<any> => {
      const response = await fetch(url + path, { method, headers: { "content-type": "application/json", origin: url, authorization: `Bearer ${token}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const result = await response.json();
      expect(response.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
      return result;
    };
    await expect.poll(async () => (await api(admin, "GET", "/api/instances")).instances.find((instance: any) => instance.instanceId === "codex")?.models.options.some((option: any) => option.id === codex.model), { timeout: hostTimeout(30_000) }).toBe(true);
    await api(admin, "PATCH", `/api/bots/${bot.id}`, { modelSelection: codex });
    const ask = async (token: string): Promise<string> => {
      const { threadId } = (await api(token, "POST", `/api/bots/${bot.id}/tasks`, { title: "Week" })).task;
      await api(token, "POST", `/api/bots/${bot.id}/messages`, { text: "Plan the week", threadId });
      return threadId;
    };
    const lines = async (threadId: string): Promise<any[]> => (await api(admin, "GET", `/api/threads/${threadId}/messages?limit=200`)).messages;
    const replies = async (threadId: string) => (await lines(threadId)).filter((message) => message.text === "done from fake codex").length;
    const calls = () => JSON.parse(readFileSync(resets, "utf8")).calls;

    const theirs = await ask(user);
    // It starts to wait for the limit only after the decision about a saved reset.
    const waits = () => { try { return readFileSync(join(dataDir, "limit-continuations.json"), "utf8").includes(theirs); } catch { return false; } };
    await expect.poll(waits, { timeout: hostTimeout(30_000) }).toBe(true);
    expect(calls()).toBeUndefined();

    const own = await ask(admin);
    await expect.poll(() => replies(own), { timeout: hostTimeout(30_000) }).toBe(1);
    expect(calls()).toMatchObject([{ creditId: "one", outcome: "reset" }]);
    await expect.poll(() => replies(theirs), { timeout: hostTimeout(30_000) }).toBe(1);
  } finally {
    await waitForExit(server, { signal: "SIGTERM" });
    await fixture.close();
  }
}, hostTimeout(180_000));
