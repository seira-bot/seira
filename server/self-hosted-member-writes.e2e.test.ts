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
const ADMIN = "admin@example.test";

it("runs what a member rewords or schedules on a shared self-hosted server at the member's level", async () => {
  const dumps = mkdtempSync(join(tmpdir(), "self-hosted-writes-"));
  const parentEnv = { ...process.env, FAKE_CLAUDE_VERSION: "2.1.284", FAKE_CLAUDE_DUMP_DIR: dumps };
  const fixture = await launchVerificationServer(parentEnv);
  const { url, dataDir } = fixture.info;
  let server: ChildProcess = fixture.child;
  let restarted = false;
  try {
    const bot = (await runControlSeira(["new-bot", "--name", "Scout", "--url", url]) as any).bot as { id: string };
    await waitForExit(server, { signal: "SIGTERM" });
    const configPath = join(dataDir, "config.json");
    writeFileSync(configPath, JSON.stringify({ ...JSON.parse(readFileSync(configPath, "utf8")), signIn: { admins: [ADMIN], members: [MEMBER] } }, null, 2));
    const registry = new SessionRegistry({ file: join(dataDir, "sessions.json"), emailScopes: (email) => (email === ADMIN ? ["admin", "client"] : ["client"]) });
    const memberToken = registry.issue({ label: MEMBER, email: MEMBER, scopes: ["client"] }).token;
    const adminToken = registry.issue({ label: ADMIN, email: ADMIN, scopes: ["admin", "client"] }).token;
    registry.close();
    const env = verificationServerEnvironment(parentEnv, dataDir, Number(new URL(url).port));
    const log = openSync(fixture.info.logPath, "a", 0o600);
    server = spawn(process.execPath, verificationServerArgs(env), { cwd: ROOT, env, stdio: ["ignore", log, log] });
    restarted = true;
    closeSync(log);
    await expect.poll(async () => {
      try { return (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
    }, { timeout: hostTimeout(30_000) }).toBe(true);

    const as = (token: string) => async (method: string, path: string, body?: unknown) => {
      const response = await fetch(url + path, { method, headers: { "content-type": "application/json", origin: url, authorization: `Bearer ${token}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const result = await response.json() as any;
      expect(response.ok, `${method} ${path}: ${response.status} ${JSON.stringify(result)}`).toBe(true);
      return result;
    };
    const member = as(memberToken), admin = as(adminToken);
    /** Whether the engine ran the turn that was asked this without a shell. */
    const confined = async (text: string): Promise<boolean> => {
      let argv: string[] = [];
      await expect.poll(() => {
        const turns = readdirSync(dumps).filter((name) => name.endsWith(".json")).map((name) => JSON.parse(readFileSync(join(dumps, name), "utf8")) as { argv: string[]; prompt?: unknown });
        argv = turns.find((turn) => JSON.stringify(turn.prompt ?? "").includes(text))?.argv ?? [];
        return argv.length > 0;
      }, { timeout: hostTimeout(30_000) }).toBe(true);
      return argv.includes("--restricted");
    };
    const idle = () => expect.poll(async () => (await admin("GET", "/api/bots")).bots.find((one: any) => one.id === bot.id).tasks.some((task: any) => task.busy), { timeout: hostTimeout(30_000) }).toBe(false);
    const words = (what: string) => `${what} ${randomUUID()}`;

    // An admin's conversation runs at the bot's level until a member rewords a line in it.
    const threadId = (await admin("POST", `/api/bots/${bot.id}/tasks`, { title: "admin" })).task.threadId as string;
    const asked = words("asked");
    const line = (await admin("POST", `/api/bots/${bot.id}/messages`, { text: asked, threadId })).message.id as string;
    expect(await confined(asked)).toBe(false);
    await idle();
    const reworded = words("reworded");
    await member("POST", `/api/bots/${bot.id}/messages/${line}/edit`, { text: reworded, threadId });
    expect.soft(await confined(reworded), "a member's reworded line").toBe(true);
    await idle();
    const after = words("after");
    await admin("POST", `/api/bots/${bot.id}/messages`, { text: after, threadId });
    expect.soft(await confined(after), "the conversation after it").toBe(true);
    await idle();

    // A routine runs as whoever last wrote it, whoever starts it.
    const routine = async (by: typeof admin, prompt: string, extra: object = {}) =>
      (await by("POST", "/api/routines", { name: "Count", prompt, botId: bot.id, target: "bot", schedule: { type: "once", at: Date.now() + 86_400_000 }, ...extra })).routine.id as string;
    const run = async (by: typeof admin, id: string, prompt: string) => { await by("POST", `/api/routines/${id}/run`); const answer = await confined(prompt); await idle(); return answer; };
    const admins = words("admin routine"), adminsId = await routine(admin, admins);
    expect(await run(member, adminsId, admins)).toBe(false);
    const members = words("member routine"), membersId = await routine(member, members);
    expect.soft(await run(admin, membersId, members), "a member's routine").toBe(true);
    const changed = words("changed routine");
    await member("PATCH", `/api/routines/${adminsId}`, { prompt: changed });
    expect.soft(await run(admin, adminsId, changed), "an admin's routine a member changed").toBe(true);
    const back = words("admin again");
    await admin("PATCH", `/api/routines/${adminsId}`, { prompt: back });
    expect.soft(await run(admin, adminsId, back), "the admin's again").toBe(false);
    // One that goes on in its own conversation opens a new one for the member's words.
    const kept = words("kept routine"), keptId = await routine(admin, kept, { sameConversation: true });
    expect(await run(admin, keptId, kept)).toBe(false);
    const keptChanged = words("kept changed");
    await member("PATCH", `/api/routines/${keptId}`, { prompt: keptChanged });
    expect.soft(await run(admin, keptId, keptChanged), "a kept conversation").toBe(true);
  } finally {
    if (restarted) await waitForExit(server, { signal: "SIGTERM" });
    await fixture.close();
    await removeTempDir(dumps);
  }
}, hostTimeout(120_000));
