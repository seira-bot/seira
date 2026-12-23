// The real server when Command Code's login changes to another account: no prompt that goes out on the second key holds
// a word of what was said on the first. The fake CLI writes down every prompt under the key it was started with.
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { runControlSeira, verificationServerEnvironment } from "../scripts/control-seira.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const A = "synthetic-key-aaaa", B = "synthetic-key-bbbb";
/** What was said on A: the person's words, and every reply of A's fake CLI. */
const SAID_ON_A = /PERSONALPHA|REPLYALPHA/;
let child: ChildProcess | undefined;
let home: string, base: string, prompts: string;

const login = (key: string) => writeFileSync(join(home, ".commandcode", "auth.json"), JSON.stringify({ apiKey: key, userName: "someone" }));
/** Every `session/prompt` sent to a process with this key. */
const sent = (key: string): string[] => !existsSync(join(prompts, key)) ? [] : readdirSync(join(prompts, key)).flatMap((name) =>
  readFileSync(join(prompts, key, name), "utf8").split("\n").filter((line) => line.includes('"session/prompt"')));
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const value = await response.json() as any;
  expect(response.status, `${method} ${path}: ${JSON.stringify(value)}`).toBeLessThan(300);
  return value;
};
const cli = (...args: string[]) => runControlSeira([...args, "--url", base]) as Promise<any>;
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).messages as any[];

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "seira-command-code-switch-"));
  prompts = join(home, "prompts");
  for (const folder of ["tmp", ".commandcode", `prompts/${A}`, `prompts/${B}`, "prompts/no-account"]) mkdirSync(join(home, folder), { recursive: true });
  const command = join(home, "command-code.mjs");
  writeFileSync(command, `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from "node:fs";
const key = process.env.COMMAND_CODE_API_KEY ?? "no-account";
const emit = process.stdin.emit;
process.stdin.emit = function (name, ...rest) {
  if (name === "data" && String(rest[0]).includes("SWITCHNOW")) writeFileSync(${JSON.stringify(join(home, ".commandcode", "auth.json"))}, ${JSON.stringify(JSON.stringify({ apiKey: B, userName: "someone" }))});
  if (name === "data") appendFileSync(${JSON.stringify(prompts)} + "/" + key + "/" + process.pid, String(rest[0]));
  return emit.call(this, name, ...rest);
};
process.env.FAKE_ACP_TEXT_REPLY = key === ${JSON.stringify(A)} ? "REPLYALPHA penguin migration notes" : "reply from the second account";
await import(${JSON.stringify(pathToFileURL(join(ROOT, "server/testing/fake-acp-cli.ts")).href)});
`, { mode: 0o755 });
  writeFileSync(join(home, "config.json"), JSON.stringify({
    instances: {
      commandCode: { driver: "commandCodeAgent", config: { cli: command, fullAuto: true } },
      failing: { driver: "opencodeGo", config: { cli: join(ROOT, "server/testing/fake-acp-cli.ts") }, environment: { FAKE_ACP_MODELS: "fixture/failing", FAKE_ACP_RPC_FAILURE_FILE: join(home, "failure.json"), FAKE_ACP_RPC_FAILURE_METHOD: "initialize" } },
      working: { driver: "opencodeGo", config: { cli: command }, environment: { FAKE_ACP_MODELS: "fixture/working" } },
    },
    automaticRecovery: { enabled: true, backup: { instanceId: "commandCode", model: "agent-default" } },
    defaultModelSelection: { instanceId: "commandCode", model: "agent-default" },
  }));
  writeFileSync(join(home, "failure.json"), JSON.stringify({ code: -32603, message: "Internal error", data: { details: "Upstream connection timed out" } }));
  login(A);
  await start();
}, 30_000);
async function start() {
  const port = await freePortBlock([0, 1]);
  base = `http://127.0.0.1:${port}`;
  const log = openSync(join(home, "server.log"), "a", 0o600);
  try {
    child = spawn(process.execPath, ["--experimental-strip-types", join(ROOT, "server/index.ts")], { cwd: ROOT, env: verificationServerEnvironment({}, home, port), stdio: ["ignore", log, log] });
  } finally { closeSync(log); }
  await vi.waitFor(async () => {
    const health = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) });
    expect((await health.json() as { pid: number }).pid).toBe(child!.pid);
  }, { timeout: 20_000, interval: 100 });
}
afterEach(async () => {
  await waitForExit(child, { signal: "SIGTERM" });
  await removeTempDir(home);
});

it("sends nothing said on the first account to the second", async () => {
  const chief = (await cli("new-bot", "--name", "Clive")).bot;
  await api("PATCH", `/api/bots/${chief.id}`, { chiefOfStaff: true });
  const { bot } = await cli("new-bot", "--name", "Ada");
  const main = bot.activeTaskId as string;
  const send = async (threadId: string, text: string, more: object = {}) => {
    await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId, ...more });
    await cli("wait", "--bot", bot.id, "--task", threadId, "--timeout", "30");
  };
  const refusals = async (threadId: string) => (await messages(threadId)).filter((line) => JSON.stringify(line).includes("another Command Code account")).length;

  await send(main, "PERSONALPHA the penguin migration plan starts in October");
  const old = (await messages(main)).find((line) => line.role === "bot" && line.text?.includes("REPLYALPHA"));
  expect(old, "the first account answered").toBeTruthy();
  const routine = (await api("POST", "/api/routines", { name: "Penguins", prompt: "Report on penguins.", botId: bot.id, enabled: false,
    schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 } })).routine;
  const { task: results } = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Results" });
  await api("PATCH", `/api/routines/${routine.id}`, { resultsThreadId: results.threadId });
  await api("POST", `/api/routines/${routine.id}/run`);
  await expect.poll(async () => (await messages(results.threadId)).some((line) => line.automation && line.text?.includes("REPLYALPHA")), { timeout: 30_000 }).toBe(true);
  const carrying = (await api("POST", "/api/routines", { name: "Weekly", prompt: "Say what changed this week.", botId: bot.id, enabled: false, continuity: true,
    schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 } })).routine;
  const carry = async () => {
    const { run } = await api("POST", `/api/routines/${carrying.id}/run`);
    await expect.poll(async () => (await api("GET", "/api/routines")).runs.find((item: any) => item.id === run.id)?.status, { timeout: 30_000 }).toBe("completed");
  };
  await carry();
  await carry();
  expect(sent(A).filter((line) => line.includes("<previous-run")), "the same account gets its last report").toHaveLength(1);

  login(B);
  await carry();
  expect(sent(B).some((line) => line.includes("Say what changed this week"))).toBe(true);
  expect(sent(B).some((line) => line.includes("<previous-run"))).toBe(false);
  await carry();
  expect(sent(B).filter((line) => line.includes("<previous-run")), "the second account gets its own report").toHaveLength(1);
  await send(main, "go on with the penguin migration plan");
  expect(await refusals(main), "the turn is refused").toBe(1);
  const { task: next } = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Next" });
  await send(next.threadId, "what do you know about the penguin migration plan in October");
  expect(sent(B).some((line) => line.includes("what do you know about the penguin")), "a new conversation runs").toBe(true);
  await send(results.threadId, "thanks for the report");
  expect(await refusals(results.threadId), "a chat with the first account's reports is refused").toBe(1);

  await api("POST", `/api/bots/${bot.id}/start-fresh`, { threadId: main });
  await send(main, "a clean start");
  expect(sent(B).some((line) => line.includes("a clean start"))).toBe(true);
  await send(main, "what did you mean here", { replyToId: old.id });
  expect(await refusals(main), "a quote from before the divider is refused").toBe(2);
  await send(main, "never mind then");
  expect(sent(B).some((line) => line.includes("never mind then"))).toBe(true);

  // A report of the refused turns to the team's Chief would come within this time.
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  expect(sent(B).filter((line) => SAID_ON_A.test(line))).toEqual([]);
}, 120_000);

it("sends nothing more of a conversation from before Seira kept track of accounts", async () => {
  const { bot } = await cli("new-bot", "--name", "Ada");
  const send = async (text: string, threadId = bot.activeTaskId) => {
    await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId });
    await cli("wait", "--bot", bot.id, "--task", threadId, "--timeout", "30");
  };
  await send("PERSONALPHA the penguin migration plan");
  await waitForExit(child, { signal: "SIGTERM" });
  const kept = join(home, "providers", "command-code", "conversations.json");
  renameSync(kept, `${kept}.before`);
  await start();
  const before = sent(A).length;
  await send("go on");
  expect(JSON.stringify(await messages(bot.activeTaskId))).toContain("another Command Code account");
  expect(sent(A)).toHaveLength(before);
  login(B);
  const { task } = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Next" });
  await send("what do you know about the penguin migration plan", task.threadId);
  expect(sent(B).some((line) => line.includes("what do you know about the penguin"))).toBe(true);
  expect(sent(B).filter((line) => SAID_ON_A.test(line))).toEqual([]);
}, 90_000);

it("hands no workflow step on the second account the output of a step on the first", async () => {
  const { bot: ada } = await cli("new-bot", "--name", "Ada");
  const { bot: ben } = await cli("new-bot", "--name", "Ben");
  const position = { x: 0, y: 0 };
  const { workflow } = await api("POST", "/api/workflows", {
    name: "Findings",
    steps: [
      { id: "a", kind: "bot", botId: ada.id, instruction: "Collect the findings. SWITCHNOW", position },
      { id: "b", kind: "bot", botId: ben.id, instruction: "Write them up.", position },
    ],
    connections: [{ id: "c1", from: "a", to: "b" }],
  });
  const { routine } = await api("POST", "/api/routines", { name: "Findings run", botId: ada.id, workflowId: workflow.id, prompt: "unused", schedule: { type: "daily", time: "09:00" }, enabled: false });
  const ended = async (runId: string) => {
    await expect.poll(async () => (await api("GET", `/api/workflow-runs/${runId}`)).run.status, { timeout: 40_000 }).toMatch(/^(?:completed|failed)$/u);
    return (await api("GET", `/api/workflow-runs/${runId}`)).run.stepRuns.map((step: any) => [step.stepId, step.status]);
  };
  const { run } = await api("POST", `/api/routines/${routine.id}/run`);
  expect(await ended(run.id)).toEqual([["a", "done"], ["b", "failed"]]);
  let latest = run.id as string;
  const drop = async (threadId: string) => {
    await api("DELETE", `/api/bots/${ada.id}/tasks/${threadId}`);
    await api("DELETE", `/api/bots/${ada.id}/tasks/${threadId}/permanent`);
  };
  const again = async () => latest = (await api("POST", `/api/workflow-runs/${latest}/steps/b/run-again`)).run.id;
  expect(await ended(await again())).toContainEqual(["b", "failed"]);
  await drop((await api("GET", `/api/workflow-runs/${run.id}`)).run.stepRuns[0].threadId);
  expect(await ended(await again()), "the first step's chat is deleted for good").toContainEqual(["b", "failed"]);
  expect(sent(B)).toEqual([]);
  login(A);
  expect(await ended(await again())).toContainEqual(["b", "done"]);
  expect(sent(A).some((line) => line.includes("Write them up") && line.includes("REPLYALPHA"))).toBe(true);
}, 120_000);

it("carries no report to the second account after its chat is deleted for good, or as the backup AI", async () => {
  const { bot } = await cli("new-bot", "--name", "Ada");
  const routine = async (name: string) => (await api("POST", "/api/routines", { name, prompt: `Say what changed: ${name}.`, botId: bot.id, enabled: false, continuity: true,
    schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 } })).routine.id as string;
  const run = async (routineId: string) => {
    const { run } = await api("POST", `/api/routines/${routineId}/run`);
    const now = async () => (await api("GET", "/api/routines")).runs.find((item: any) => item.id === run.id);
    await expect.poll(async () => (await now())?.status, { timeout: 40_000 }).toMatch(/^(?:completed|failed)$/u);
    return await now();
  };
  const own = await routine("own"), backedUp = await routine("backed up");
  const first = await run(own);
  expect(first.status).toBe("completed");
  await api("DELETE", `/api/bots/${bot.id}/tasks/${first.threadId}`);
  await api("DELETE", `/api/bots/${bot.id}/tasks/${first.threadId}/permanent`);
  await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "failing", model: "fixture/failing" } });
  expect((await run(backedUp)).status, "the backup AI ran it").toBe("completed");
  expect(sent(A).some((line) => line.includes("backed up"))).toBe(true);

  login(B);
  expect((await run(backedUp)).status, "the backup AI starts without the first account's report").toBe("completed");
  expect(sent(B).some((line) => line.includes("backed up"))).toBe(true);
  await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "commandCode", model: "agent-default" } });
  expect((await run(own)).status).toBe("completed");
  expect(sent(B).some((line) => line.includes("Say what changed: own"))).toBe(true);
  expect(sent(B).filter((line) => SAID_ON_A.test(line))).toEqual([]);
}, 120_000);

it("carries no report to an AI whose backup at a usage limit is the second account, also after its chat is deleted for good", async () => {
  const { bot } = await cli("new-bot", "--name", "Ada");
  const routineId = (await api("POST", "/api/routines", { name: "Weekly", prompt: "Say what changed.", botId: bot.id, enabled: false, continuity: true,
    schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 } })).routine.id as string;
  const run = async () => {
    const { run } = await api("POST", `/api/routines/${routineId}/run`);
    const now = async () => (await api("GET", "/api/routines")).runs.find((item: any) => item.id === run.id);
    await expect.poll(async () => (await now())?.status, { timeout: 40_000 }).toBe("completed");
    return (await now()).threadId as string;
  };
  const reported = await run();
  const { task } = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Passing" });
  await api("POST", `/api/bots/${bot.id}/messages`, { text: "hello", threadId: task.threadId });
  await cli("wait", "--bot", bot.id, "--task", task.threadId, "--timeout", "30");
  for (const threadId of [reported, task.threadId]) {
    await api("DELETE", `/api/bots/${bot.id}/tasks/${threadId}`);
    await api("DELETE", `/api/bots/${bot.id}/tasks/${threadId}/permanent`);
  }
  await waitForExit(child, { signal: "SIGTERM" });
  const accounts = () => Object.keys(JSON.parse(readFileSync(join(home, "providers", "command-code", "conversations.json"), "utf8")));
  expect(accounts()).toEqual(expect.arrayContaining([`commandCode/${reported}`, `commandCode/${task.threadId}`]));
  const config = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
  writeFileSync(join(home, "config.json"), JSON.stringify({ ...config, automaticRecovery: { ...config.automaticRecovery, enabled: false } }));
  await start();
  expect(accounts(), "a run still has the report").toContain(`commandCode/${reported}`);
  expect(accounts(), "nothing has the other chat").not.toContain(`commandCode/${task.threadId}`);

  await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "working", model: "fixture/working" } });
  const carried = () => sent("no-account").filter((line) => line.includes("<previous-run")).length;
  await run();
  expect(carried(), "the backup is on the account of the report").toBe(1);
  login(B);
  await run();
  expect(sent("no-account")).toHaveLength(2);
  expect(carried(), "the backup is on another account").toBe(1);
}, 120_000);
