// A whole server on two fake providers, Claude and Codex, for groups of helper tasks: what each helper does is chosen by
// its task's id, and the server can crash and start again on the same data.
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, vi } from "vitest";

import { launchVerificationServer, runControlSeira, verificationServerArgs, verificationServerEnvironment } from "../../scripts/control-seira.ts";
import type { SubagentGroupField, SubagentGroupView } from "../../shared/subagent-group.ts";
import { removeTempDir, waitForExit } from "./cleanup.ts";
import { hostTimeout } from "./host-timeout.ts";
import { readJsonLines } from "./json-lines.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
export const CLAUDE = { provider: "claude", model: "claude-sonnet-5" };
export const CODEX = { provider: "codex", model: "gpt-fake-default" };
export const CODEX_ANSWER = "done from fake codex";

export interface Lead { id: string; threadId: string }
export interface ChatLine extends Partial<SubagentGroupField> { id: string; role: string; kind: string; text?: string }
export interface HelperStart { files: Record<string, string>; provider: "claude" | "codex" }
/** What the helper of one task does before it answers. */
export interface HelperAct { /** It works until `release` names its task. */ hold?: true; /** Its provider ends the turn with this error. Claude only. */ fail?: string; writes?: Record<string, string> }

/** The engine that the server starts: the fake of the provider, told by the folder it runs in which task it does. */
const engine = (provider: "claude" | "codex", fake: string, acts: string) => `#!/usr/bin/env node
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
const acts = ${JSON.stringify(acts)}, provider = ${JSON.stringify(provider)};
const task = /[\\\\/]group-workspaces[\\\\/]/.test(process.cwd()) ? basename(process.cwd()) : null;
const file = (name) => join(acts, name);
const turn = provider === "codex" ? process.argv[2] === "app-server" : process.argv.includes("stream-json");
if (existsSync(file("codex-email"))) process.env.FAKE_CODEX_ACCOUNT_EMAIL = readFileSync(file("codex-email"), "utf8");
if (task && turn) {
  const act = existsSync(file(task + ".json")) ? JSON.parse(readFileSync(file(task + ".json"), "utf8")) : {};
  const files = Object.fromEntries(readdirSync(".", { recursive: true }).filter((name) => statSync(name).isFile()).map((name) => [name.replaceAll("\\\\", "/"), readFileSync(name, "utf8")]));
  appendFileSync(file(task + ".starts"), JSON.stringify({ provider, files }) + "\\n");
  for (const [name, text] of Object.entries(act.writes ?? {})) writeFileSync(name, text);
  if (act.fail) Object.assign(process.env, { FAKE_CLAUDE_MODE: "api-error", FAKE_CLAUDE_API_ERROR: act.fail });
  if (act.hold) Object.assign(process.env, { FAKE_CODEX_COMMAND: "true", FAKE_CODEX_COMMAND_GATE: file(task + ".go") });
}
process.stdin.on("end", () => process.exit(0));
await import(${JSON.stringify(new URL(fake, import.meta.url).href)});
`;

/** Stands in for bubblewrap, which most test hosts lack: it runs the engine with no box around it, so only Seira's own
 * checks hold a writer to its paths. It starts neither the bridges nor the probe that attacks the box from inside. */
const BOX_STAND_IN = `#!/bin/sh
while [ $# -gt 0 ] && [ "$1" != "--" ]; do shift; done
[ $# -gt 0 ] || exit 0
shift
case "$*" in
  *box-probe*) exit 1 ;;
  *box-bridge*) while [ "$1" != "--" ]; do shift; done; shift ;;
esac
exec "$@"
`;

/** `box`: tasks may change files, on Linux alone. Such a server can't start again, as its folder for the box is the launcher's. */
export async function launchHelperTasks({ box = false }: { box?: boolean } = {}) {
  const extra = mkdtempSync(join(tmpdir(), "seira-helper-tasks-"));
  if (box) { writeFileSync(join(extra, "bwrap"), BOX_STAND_IN); chmodSync(join(extra, "bwrap"), 0o755); }
  const parentEnv = { ...process.env, FAKE_CLAUDE_VERSION: "2.1.400", FAKE_CLAUDE_AUTH_EMAIL: "ada@example.test",
    ...(box ? { SEIRA_VERIFY_BOT_BOX: "1", PATH: `${extra}${delimiter}${process.env.PATH}` } : {}) };
  const fixture = await launchVerificationServer(parentEnv, undefined, undefined, undefined, undefined, { scripted: true }, ["codex"]);
  const { url, dataDir, logPath } = fixture.info, planPath = join(dataDir, "room-plan.json");
  let server: ChildProcess | undefined = fixture.child;
  const plans: Record<string, unknown> = {}, gates: Array<{ promptIncludes: string; gateFile: string }> = [];

  const ask = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const response = await fetch(url + path, { method, headers: { "content-type": "application/json", origin: url }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  const done = async (method: string, path: string, body?: unknown) => {
    const answer = await ask(method, path, body);
    expect(answer.status, `${method} ${path}: ${JSON.stringify(answer.body)}`).toBeLessThan(300);
    return answer.body;
  };
  const close = async () => {
    await waitForExit(server, { signal: "SIGTERM", graceMs: 15_000 });
    await fixture.close();
    await removeTempDir(extra);
  };
  const poll = <T>(read: () => T | Promise<T>) => expect.poll(read, { timeout: hostTimeout(45_000), interval: 100 });
  const messages = async (threadId: string) => (await done("GET", `/api/threads/${threadId}/messages?limit=200`)).messages as ChatLine[];
  const cards = async (lead: Lead) => (await messages(lead.threadId)).filter((line) => line.subagentGroup);
  const idle = (which: (bot: { id: string }) => boolean) => vi.waitFor(async () => {
    const { bots } = await done("GET", "/api/bots") as { bots: Array<{ id: string; busy?: boolean }> };
    expect(bots.filter((bot) => which(bot) && bot.busy)).toEqual([]);
  }, { timeout: hostTimeout(45_000), interval: 100 });
  /** Waits for the bot's turn to end first: a message during a turn goes into that turn, and the scripted engine starts no other for it. */
  const send = async (to: Lead, text: string) => {
    await idle(({ id }) => id === to.id);
    expect((await ask("POST", `/api/bots/${to.id}/messages`, { text, threadId: to.threadId, sendId: randomUUID() })).status).toBe(202);
  };
  /** Why the server refused what the bot proposed. */
  const refusals = (lead: Lead): string[] => readJsonLines<any>(`${planPath}.evidence.jsonl`).filter((turn) => turn.botId === lead.id)
    .flatMap((turn) => (turn.evidence ?? []).filter((one: any) => one.step?.tool === "propose_helpers" && (one.response.error || one.response.result?.isError)).map((one: any) => String(one.response.result?.content?.[0]?.text ?? one.response.error?.message)));
  const starts = (task: string): HelperStart[] => readJsonLines(join(extra, `${task}.starts`));
  const signInCodex = (email: string, workspace: string) => {
    writeFileSync(join(extra, "codex-email"), email);
    writeFileSync(join(dataDir, ".codex", "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: workspace } }));
  };

  try {
    mkdirSync(join(dataDir, ".codex"), { recursive: true });
    signInCodex("ada@example.test", "workspace-one");
    for (const [provider, fake] of [["claude", "./fake-claude-cli.ts"], ["codex", "./fake-codex-app-server.ts"]] as const) {
      const cli = join(extra, `${provider}.mjs`);
      writeFileSync(cli, engine(provider, fake, extra), { mode: 0o700 });
      await done("PATCH", `/api/instances/${provider}`, { cli });
    }
    await done("PUT", "/api/subagent-groups/models", { models: [{ instanceId: "claude", model: CLAUDE.model }, { instanceId: "codex", model: CODEX.model }] });
  } catch (error) { await close(); throw error; }

  return {
    dataDir, ask, done, poll, messages, cards, send, starts, refusals, signInCodex, close,
    /** A bot that answers HELP-ME with a proposal of `tasks`, and STILL-THERE with a word. `refused`: the server takes no such proposal. */
    async lead(name: string, tasks: unknown[], refused = false): Promise<Lead> {
      const { bot } = await runControlSeira(["new-bot", "--name", name, "--url", url]) as { bot: { id: string; activeTaskId: string } };
      plans[bot.id] = { script: [
        { key: "PROPOSE", repeat: true, match: ["HELP-ME"], steps: [{ tool: "propose_helpers", arguments: { tasks }, ...(refused ? { expectError: true } : {}) }], reply: refused ? "They were refused." : "Approve them to start." },
        { key: "TALK", repeat: true, match: ["STILL-THERE"], reply: "Yes, still here." },
      ] };
      writeFileSync(planPath, JSON.stringify(plans));
      return { id: bot.id, threadId: bot.activeTaskId };
    },
    /** `task` marks its hold with its own instructions, which have to hold `HOLD <id>.` for a Claude helper. */
    act(task: string, act: HelperAct) {
      writeFileSync(join(extra, `${task}.json`), JSON.stringify(act));
      if (!act.hold) return;
      gates.push({ promptIncludes: `HOLD ${task}.`, gateFile: join(extra, `${task}.go`) });
      writeFileSync(`${planPath}.gates.json`, JSON.stringify(gates));
    },
    release: (task: string) => writeFileSync(join(extra, `${task}.go`), ""),
    view: async (id: string) => await done("GET", `/api/subagent-groups/${id}`) as SubagentGroupView,
    /** The person asks, and the bot's proposal is on its card. */
    async proposed(lead: Lead): Promise<SubagentGroupView> {
      const before = (await cards(lead)).length;
      await send(lead, "HELP-ME");
      await poll(async () => [(await cards(lead)).length, refusals(lead)]).toEqual([before + 1, []]);
      return await done("GET", `/api/subagent-groups/${(await cards(lead)).at(-1)!.subagentGroup!.id}`) as SubagentGroupView;
    },
    approve: (group: SubagentGroupView) => ask("POST", `/api/subagent-groups/${group.id}/approve`, { digest: group.digest }),
    statuses: async (id: string) => Object.fromEntries(((await done("GET", `/api/subagent-groups/${id}`)) as SubagentGroupView).tasks.map((task) => [task.id, task.status])),
    reports: async (lead: Lead, id: string) => (await messages(lead.threadId)).filter((line) => line.subagentGroupReport === id),
    /** Every conversation but the one of `lead`, as the app reads it once no other bot works. */
    async others(lead: Lead) {
      await idle(({ id }) => id !== lead.id);
      const { bots, groups } = await done("GET", "/api/bots") as { bots: Array<{ id: string; tasks: Array<{ threadId: string }> }>; groups: Array<{ id: string; tasks?: Array<{ threadId: string }>; threadId: string }> };
      const threads = [...bots.flatMap(({ tasks }) => tasks.map(({ threadId }) => threadId)), ...groups.map(({ threadId }) => threadId)].filter((threadId) => threadId !== lead.threadId);
      return { bots: bots.filter(({ id }) => id !== lead.id), ownThreads: bots.find(({ id }) => id === lead.id)!.tasks.filter(({ threadId }) => threadId !== lead.threadId), groups, said: Object.fromEntries(await Promise.all(threads.map(async (threadId) => [threadId, await messages(threadId)]))) };
    },
    async crash() { await waitForExit(server, { signal: "SIGKILL", graceMs: 20_000 }); server = undefined; },
    async restart() {
      if (box) throw new Error("a server with the box does not start again");
      const env = verificationServerEnvironment(parentEnv, dataDir, Number(new URL(url).port)), log = openSync(logPath, "a", 0o600);
      const child = server = spawn(process.execPath, verificationServerArgs(env), { cwd: ROOT, env, stdio: ["ignore", log, log] });
      closeSync(log);
      await poll(async () => {
        if (child.exitCode !== null) throw new Error(`the server did not start again; see ${logPath}\n${readFileSync(logPath, "utf8").slice(-2_000)}`);
        return fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) }).then(({ ok }) => ok, () => false);
      }).toBe(true);
    },
  };
}
export type HelperTasks = Awaited<ReturnType<typeof launchHelperTasks>>;
