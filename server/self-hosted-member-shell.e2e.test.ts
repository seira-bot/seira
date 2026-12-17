import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

it("runs a member's conversation on a shared self-hosted server without a shell", async () => {
  const dumps = mkdtempSync(join(tmpdir(), "self-hosted-member-"));
  const parentEnv = { ...process.env, FAKE_CLAUDE_VERSION: "2.1.284", FAKE_CLAUDE_DUMP_DIR: dumps };
  const fixture = await launchVerificationServer(parentEnv);
  const { url, dataDir } = fixture.info;
  let server: ChildProcess = fixture.child;
  let restarted = false;
  try {
    const bot = (await runControlSeira(["new-bot", "--name", "Scout", "--url", url]) as any).bot as { id: string; threadId: string };
    await waitForExit(server, { signal: "SIGTERM" });
    const configPath = join(dataDir, "config.json");
    writeFileSync(configPath, JSON.stringify({ ...JSON.parse(readFileSync(configPath, "utf8")), signIn: { admins: [], members: [MEMBER] } }, null, 2));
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

    const api = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(url + path, { method, headers: { "content-type": "application/json", origin: url, authorization: `Bearer ${token}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const result = await response.json() as any;
      expect(response.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
      return result;
    };
    const confinedTurn = async (threadId: string) => {
      for (const name of readdirSync(dumps)) rmSync(join(dumps, name));
      await api("POST", `/api/bots/${bot.id}/messages`, { text: "hello", threadId });
      let argv: string[] = [];
      await expect.poll(() => {
        const files = readdirSync(dumps).filter((name) => name.endsWith(".json"));
        argv = files.length ? JSON.parse(readFileSync(join(dumps, files.at(-1)!), "utf8")).argv : [];
        return argv.length > 0;
      }, { timeout: hostTimeout(30_000) }).toBe(true);
      expect(argv).toContain("--restricted");
      expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("default");
      expect(argv[argv.indexOf("--tools") + 1]).not.toMatch(/Bash/);
      expect(argv).toContain("--strict-mcp-config");
    };
    // Their first line in the owner's own conversation already runs without a shell.
    await confinedTurn(bot.threadId);
    await confinedTurn(((await api("POST", `/api/bots/${bot.id}/tasks`, { title: "member" })).task as { threadId: string }).threadId);
  } finally {
    if (restarted) await waitForExit(server, { signal: "SIGTERM" });
    await fixture.close();
    await removeTempDir(dumps);
  }
}, hostTimeout(120_000));
