import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlSeira, verificationServerArgs, verificationServerEnvironment } from "../scripts/control-seira.ts";
import { SessionRegistry } from "./sessions.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const OWNER_TITLE = "OWNER-TITLE-MARKER-41c2";
const OTHER_TITLE = "OTHER-MEMBER-TITLE-MARKER-83d7";
const MEMBER_TITLE = "MEMBER-OWN-TITLE-MARKER-17ab";
const ROUTINE_NAME = "OWNER-ROUTINE-NAME-MARKER-5e90";
const SOLO_WORKFLOW_NAME = "SOLO-WORKFLOW-NAME-MARKER-2c71";
const WORKFLOW_NAME = "OWNER-WORKFLOW-NAME-MARKER-9a14";
const ROUTINE_PROMPT = "OWNER-ROUTINE-PROMPT-MARKER-b6f3 check the payroll sheet";
const MEMBER = "member@example.test";
const OTHER = "other-member@example.test";

it("shows a member's bot turn only that member's conversations and no owner triggers", async () => {
  const owner = randomBytes(32).toString("base64url");
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, init = {}) => realFetch(input, { ...init,
    headers: { ...Object.fromEntries(new Headers(init.headers)), "x-seira-desktop-owner": owner } });
  const routesFile = join(process.env.TMPDIR ?? "/tmp", `member-turn-reads-${process.pid}.json`);
  const parentEnv = { ...process.env, SEIRA_TEST_DESKTOP_OWNER_TOKEN: owner, FAKE_CLAUDE_VERSION: "2.1.284", FAKE_CLAUDE_TOOL_ROUTES: routesFile };
  writeFileSync(routesFile, "{}");
  const fixture = await launchVerificationServer(parentEnv);
  const { url, dataDir } = fixture.info;
  let server: ChildProcess = fixture.child;
  let restarted = false;
  try {
    const tokens: Record<string, string> = {};
    const api = async (as: string, method: string, path: string, body?: unknown) => {
      const headers: Record<string, string> = { "content-type": "application/json", origin: url };
      if (as === "owner") headers["x-seira-desktop-owner"] = owner; else headers.authorization = `Bearer ${tokens[as]}`;
      const response = await realFetch(url + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const result = await response.json() as any;
      expect(response.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
      return result;
    };
    const control = (...args: string[]) => runControlSeira([...args, "--url", url]) as Promise<any>;
    const toolOutputs = async (as: string, threadId: string, tool: string, count: number): Promise<string[]> => {
      let found: string[] = [];
      await expect.poll(async () => {
        const messages = (await api(as, "GET", `/api/threads/${encodeURIComponent(threadId)}/messages?limit=50`)).messages as any[];
        const calls = messages.filter((one) => one.tool && new RegExp(`${tool}$`).test(String(one.tool.name)));
        found = await Promise.all(calls.map(async (one) => String((await api(as, "GET", `/api/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(one.id)}/tool`)).output ?? "")));
        return found.length;
      }, { timeout: hostTimeout(30_000) }).toBe(count);
      return found;
    };
    const ask = async (as: string, botId: string, threadId: string, text: string) => {
      await api(as, "POST", `/api/bots/${botId}/messages`, { text, threadId });
      await expect.poll(async () => (await api(as, "GET", `/api/threads/${encodeURIComponent(threadId)}/messages?limit=50`)).messages
        .some((one: any) => one.role === "bot" && !one.tool && typeof one.text === "string" && one.text.length > 0), { timeout: hostTimeout(30_000) }).toBe(true);
    };

    const bot = (await control("new-bot", "--name", "Scout")).bot as { id: string };
    const ownerTask = (await api("owner", "POST", `/api/bots/${bot.id}/tasks`, { title: OWNER_TITLE })).task as { threadId: string };
    const routine = (await api("owner", "POST", "/api/routines", { name: ROUTINE_NAME, prompt: ROUTINE_PROMPT, botId: bot.id, enabled: true,
      schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 } })).routine as { id: string };
    const writer = (await control("new-bot", "--name", "Writer")).bot as { id: string };
    const position = { x: 0, y: 0 };
    await api("owner", "POST", "/api/workflows", { name: WORKFLOW_NAME, connections: [{ id: "c1", from: "a", to: "b" }], steps: [
      { id: "a", kind: "bot", botId: bot.id, instruction: "Collect.", position }, { id: "b", kind: "bot", botId: writer.id, instruction: "Write.", position }] });
    const solo = (await control("new-bot", "--name", "Solo")).bot as { id: string };
    await api("owner", "POST", "/api/workflows", { name: SOLO_WORKFLOW_NAME, connections: [{ id: "c1", from: "a", to: "b" }], steps: [
      { id: "a", kind: "bot", botId: solo.id, instruction: "Collect.", position }, { id: "b", kind: "bot", botId: writer.id, instruction: "Write.", position }] });
    const routineEnabled = async () => ((await api("owner", "GET", "/api/routines")).routines as any[]).find((one) => one.id === routine.id).enabled;
    writeFileSync(routesFile, JSON.stringify({
      "SOLO-ASK-WORKFLOWS": [{ server: "agents", name: "trigger_info", input: { action: "workflows" } }],
      "ASK-WORKFLOWS": [{ server: "agents", name: "trigger_info", input: { action: "workflows" } }],
      "ASK-TRIGGER-CHANGE": [{ server: "agents", name: "manage_trigger", input: { trigger_id: routine.id, action: "pause" } },
        { server: "agents", name: "manage_trigger", input: { trigger_id: routine.id, action: "run_now" } }],
      "ASK-LIST-THREADS": [{ server: "agents", name: "list_threads", input: {} }],
      "ASK-TRIGGER-INFO": [{ server: "agents", name: "trigger_info", input: {} }, { server: "agents", name: "trigger_info", input: { trigger_id: routine.id } }],
    }));

    const soloTask = (await api("owner", "POST", `/api/bots/${solo.id}/tasks`, { title: "SOLO" })).task as { threadId: string };
    await ask("owner", solo.id, soloTask.threadId, "SOLO-ASK-WORKFLOWS");
    expect((await toolOutputs("owner", soloTask.threadId, "trigger_info", 1))[0]).toContain(SOLO_WORKFLOW_NAME);

    await waitForExit(server, { signal: "SIGTERM" });
    const configPath = join(dataDir, "config.json");
    writeFileSync(configPath, JSON.stringify({ ...JSON.parse(readFileSync(configPath, "utf8")), shareComputer: { enabled: true },
      signIn: { admins: [], members: [MEMBER, OTHER] } }, null, 2));
    const registry = new SessionRegistry({ file: join(dataDir, "sessions.json"), emailScopes: () => ["client"] });
    for (const email of [MEMBER, OTHER]) tokens[email] = registry.issue({ label: email, email, scopes: ["client"] }).token;
    registry.close();
    const env = verificationServerEnvironment(parentEnv, dataDir, Number(new URL(url).port));
    const log = openSync(fixture.info.logPath, "a", 0o600);
    server = spawn(process.execPath, verificationServerArgs(env), { cwd: ROOT, env, stdio: ["ignore", log, log] });
    restarted = true;
    closeSync(log);
    await expect.poll(async () => {
      try { return (await realFetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
    }, { timeout: hostTimeout(30_000) }).toBe(true);

    const otherTask = (await api(OTHER, "POST", `/api/bots/${bot.id}/tasks`, { title: OTHER_TITLE })).task as { threadId: string };
    const memberTask = (await api(MEMBER, "POST", `/api/bots/${bot.id}/tasks`, { title: MEMBER_TITLE })).task as { threadId: string };

    await ask(MEMBER, bot.id, memberTask.threadId, "ASK-LIST-THREADS");
    const [memberThreads] = await toolOutputs(MEMBER, memberTask.threadId, "list_threads", 1);
    expect(memberThreads).toContain(memberTask.threadId);
    for (const hidden of [OWNER_TITLE, OTHER_TITLE, ownerTask.threadId, otherTask.threadId]) expect(memberThreads, hidden).not.toContain(hidden);

    await ask("owner", bot.id, ownerTask.threadId, "ASK-LIST-THREADS");
    const [ownerThreads] = await toolOutputs("owner", ownerTask.threadId, "list_threads", 1);
    for (const shown of [ownerTask.threadId, memberTask.threadId, otherTask.threadId]) expect(ownerThreads, shown).toContain(shown);

    await ask(MEMBER, bot.id, memberTask.threadId, "ASK-TRIGGER-INFO");
    const memberTriggers = await toolOutputs(MEMBER, memberTask.threadId, "trigger_info", 2);
    for (const hidden of [ROUTINE_NAME, ROUTINE_PROMPT, routine.id]) for (const output of memberTriggers) expect(output, hidden).not.toContain(hidden);
    expect(memberTriggers[1]).toContain("No trigger with that id");

    await ask("owner", bot.id, ownerTask.threadId, "ASK-TRIGGER-INFO");
    const ownerTriggers = await toolOutputs("owner", ownerTask.threadId, "trigger_info", 2);
    expect(ownerTriggers[0]).toContain(ROUTINE_NAME);
    expect(ownerTriggers[1]).toContain(ROUTINE_PROMPT);

    await ask(MEMBER, bot.id, memberTask.threadId, "ASK-WORKFLOWS");
    for (const output of await toolOutputs(MEMBER, memberTask.threadId, "trigger_info", 3).then((all) => all.slice(2))) expect(output).not.toContain(WORKFLOW_NAME);

    await ask(MEMBER, bot.id, memberTask.threadId, "ASK-TRIGGER-CHANGE");
    const memberChanges = await toolOutputs(MEMBER, memberTask.threadId, "manage_trigger", 2);
    for (const output of memberChanges) {
      expect(output).toContain("Ask the owner of this computer or an admin to set up routines, workflows and group chats.");
      for (const hidden of [ROUTINE_NAME, ROUTINE_PROMPT]) expect(output, hidden).not.toContain(hidden);
    }
    expect(await routineEnabled()).toBe(true);
    expect(((await api("owner", "GET", "/api/routines")).runs as any[]).filter((run) => run.routineId === routine.id)).toHaveLength(0);

    await ask("owner", bot.id, ownerTask.threadId, "ASK-TRIGGER-CHANGE");
    await toolOutputs("owner", ownerTask.threadId, "manage_trigger", 2);
    expect(await routineEnabled()).toBe(false);
  } finally {
    globalThis.fetch = realFetch;
    if (restarted) await waitForExit(server, { signal: "SIGTERM" });
    await fixture.close();
  }
}, hostTimeout(180_000));
