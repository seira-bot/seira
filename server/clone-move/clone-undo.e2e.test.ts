// Undo and restarts on a real server with the fake engine: what runs is stopped, and nothing starts after the proof.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, openSync, closeSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { launchVerificationServer, verificationServerArgs, verificationServerEnvironment, type VerificationServer } from "../../scripts/control-seira.ts";
import { waitForExit } from "../testing/cleanup.ts";
import { hostTimeout } from "../testing/host-timeout.ts";
import { commitWithData } from "../testing/clone-copy.ts";
import { type CloneDrain, createCloneMove } from "./clone-move.ts";
import { type CloneMessage, verifiedMessage } from "./messages.ts";
import { CLONE_MOVE_FILE } from "./record.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const calm: CloneDrain = { stop: async () => {}, idle: () => true };

let fixture: VerificationServer | undefined, child: ChildProcess | undefined;
const folders: string[] = [];
const strays: ChildProcess[] = [];
afterEach(async () => {
  await waitForExit(child, { signal: "SIGKILL" });
  await fixture?.close();
  for (const stray of strays.splice(0)) { try { process.kill(-stray.pid!, "SIGKILL"); } catch {} }
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  fixture = child = undefined;
});
const folder = (name: string) => { const made = mkdtempSync(join(tmpdir(), name)); folders.push(made); return made; };

const recordOf = () => JSON.parse(readFileSync(join(fixture!.info.dataDir, CLONE_MOVE_FILE), "utf8"));
const here = () => createCloneMove({ dataDir: fixture!.info.dataDir, installation: readFileSync(join(fixture!.info.dataDir, "environment-id"), "utf8").trim() });
const elsewhere = () => createCloneMove({ dataDir: folder("seira-clone-other-"), installation: "the-other-server" });

/** Makes this server the committed copy of another synthetic installation, which can ask for the undo. */
function committed() {
  const source = elsewhere(), target = here();
  const { operation } = source.source.reserve(target.identity());
  const staged = target.target.stage({ operation, source: source.identity(), expiresAt: Date.now() + 3_600_000, busy: () => false });
  commitWithData(target, operation, source.source.freeze(operation, { staged, busy: () => false, automations: () => [] }));
  return { operation, request: source.source.undo(operation), parties: { operation, source: source.identity(), target: target.identity() } };
}

async function restart(env: NodeJS.ProcessEnv): Promise<void> {
  const { url, dataDir, logPath } = fixture!.info;
  const childEnv = verificationServerEnvironment(env, dataDir, Number(new URL(url).port));
  const log = openSync(logPath, "a", 0o600);
  child = spawn(process.execPath, verificationServerArgs(childEnv), { cwd: ROOT, env: childEnv, stdio: ["ignore", log, log] });
  closeSync(log);
  await expect.poll(async () => { try { return (await fetch(`${url}/api/health`)).ok; } catch { return false; } }, { timeout: hostTimeout(30_000), interval: 100 }).toBe(true);
}
const request = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(new URL(path, fixture!.info.url), { method, headers: { "content-type": "application/json", origin: fixture!.info.url }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
};
const made = async (method: string, path: string, body?: unknown) => {
  const answer = await request(method, path, body);
  expect(answer.status, `${method} ${path}: ${JSON.stringify(answer.body)}`).toBeLessThan(300);
  return answer.body;
};

/** The engine processes that ran a turn, by the dump each one leaves. */
const turnsIn = (dir: string) => readdirSync(dir).filter((name) => name.endsWith(".json")).map((name) => ({ pid: Number(name.split("-")[0]), at: statSync(join(dir, name)).mtimeMs }));
const alive = (pid: number) => {
  try { const stat = readFileSync(`/proc/${pid}/stat`, "utf8"); return !"ZX".includes(stat.slice(stat.lastIndexOf(")") + 2)[0]!); } catch { return false; }
};
/** Asks the running server for one step of a clone (server/testing/clone-undo-hooks.mjs). */
async function ask(step: unknown): Promise<any> {
  const [asked, answered] = ["test-clone-undo.json", "test-clone-undo-answer.json"].map((name) => join(fixture!.info.dataDir, name)) as [string, string];
  rmSync(answered, { force: true });
  writeFileSync(`${asked}.tmp`, JSON.stringify(step));
  renameSync(`${asked}.tmp`, asked);
  await expect.poll(() => existsSync(answered), { timeout: hostTimeout(90_000), interval: 20 }).toBe(true);
  return JSON.parse(readFileSync(answered, "utf8"));
}
const environment = (dumps: string) => ({ ...process.env, FAKE_CLAUDE_VERSION: "2.1.284", FAKE_CLAUDE_DUMP_DIR: dumps, SEIRA_TEST_CLONE_UNDO: "1" });

describe.skipIf(process.platform !== "linux")("undo on a server at work", () => {
  it("is ready for a freeze once its idle sessions are closed, and never while a turn runs", async () => {
    const dumps = folder("seira-undo-turns-"), env = { ...environment(dumps), FAKE_CLAUDE_MODE: "hang", FAKE_CLAUDE_FINISH_GATE: join(dumps, "finish") };
    fixture = await launchVerificationServer(env);
    const bot = (await made("GET", "/api/bots")).bots[0];
    const routine = (await made("POST", "/api/routines", { name: "On", prompt: "On.", botId: bot.id, enabled: true, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 } })).routine;
    await made("POST", `/api/bots/${bot.id}/messages`, { text: "Long job", threadId: bot.threadId });
    await expect.poll(() => turnsIn(dumps).length, { timeout: hostTimeout(30_000) }).toBe(1);
    const engine = turnsIn(dumps)[0]!.pid;
    expect(await ask({ rest: true })).toMatchObject({ before: true, rested: false, busy: true });
    expect(alive(engine), "asking stopped a turn").toBe(true);

    writeFileSync(join(dumps, "finish"), "");
    await expect.poll(async () => (await request("GET", "/api/bots")).body.bots[0].busy, { timeout: hostTimeout(30_000) }).toBe(false);
    expect(alive(engine), "the session stays open between turns").toBe(true);
    await expect.poll(async () => (await ask({ rest: true })).rested, { timeout: hostTimeout(60_000) }).toBe(true);
    expect(await ask({ rest: true })).toEqual({ before: false, rested: true, busy: false, automations: [`routine:${routine.id}`] });
    expect(alive(engine)).toBe(false);
  }, hostTimeout(180_000));

  it("stops what runs, drains or refuses each start that races with it, and starts nothing after the proof", async () => {
    const dumps = folder("seira-undo-turns-"), env = { ...environment(dumps), FAKE_CLAUDE_MODE: "hang" };
    fixture = await launchVerificationServer(env);
    const bots = [(await made("GET", "/api/bots")).bots[0]];
    for (const name of ["Ada", "Bea", "Cal"]) bots.push((await made("POST", "/api/bots", { name })).bot);
    const room = (await made("POST", "/api/groups", { name: "Room", memberIds: [bots[1].id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bots[1].id } } })).group;
    const routine = (await made("POST", "/api/routines", { name: "Check", prompt: "Check.", botId: bots[2].id, enabled: false, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 } })).routine;
    await waitForExit(fixture.child, { signal: "SIGTERM" });
    const { operation, request: undo, parties } = committed();
    await restart(env);

    await made("POST", `/api/bots/${bots[0].id}/messages`, { text: "Long job", threadId: bots[0].threadId });
    await made("POST", `/api/groups/${room.id}/messages`, { text: "Long talk" });
    await made("POST", `/api/routines/${routine.id}/run`);
    await expect.poll(() => turnsIn(dumps).length, { timeout: hostTimeout(30_000) }).toBeGreaterThanOrEqual(3);

    const answers: number[] = [];
    let racing = true;
    const race = (async () => {
      const sent: Array<Promise<unknown>> = [];
      for (let n = 0; racing; n += 1) {
        const bot = bots[n % bots.length];
        sent.push(request("POST", `/api/bots/${bot.id}/messages`, { text: `Race ${n}`, threadId: bot.threadId }).then((answer) => answers.push(answer.status)));
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      await Promise.all(sent);
    })();
    // A slow host can need longer than any fixed wait to take its first message.
    await expect.poll(() => answers.includes(202), { timeout: hostTimeout(30_000), interval: 5 }).toBe(true);
    const answer = await ask({ operation, request: undo }) as { proof?: CloneMessage; at: number; error?: string };
    expect(turnsIn(dumps).filter(({ pid }) => alive(pid)), "an engine outlived the proof").toEqual([]);
    expect(answer.error).toBeUndefined();
    expect(verifiedMessage("stopped", parties, answer.proof)).toEqual(answer.proof);
    expect(recordOf().target.state).toBe("revoked");

    await new Promise((resolve) => setTimeout(resolve, 3_000));
    racing = false;
    await race;
    expect(answers).toContain(202);
    expect(answers.at(-1)).toBe(409);
    expect(turnsIn(dumps).filter(({ at }) => at > answer.at), "a turn started after the proof").toEqual([]);

    const before = turnsIn(dumps).length;
    await waitForExit(child, { signal: "SIGTERM" });
    await restart(env);
    expect((await request("POST", `/api/bots/${bots[0].id}/messages`, { text: "Again", threadId: bots[0].threadId })).status).toBe(409);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect(turnsIn(dumps).length, "a delayed start after the restart").toBe(before);
  }, hostTimeout(240_000));

  it("finishes a revocation that a crash cut off, once the engines the crash left are gone", async () => {
    const dumps = folder("seira-undo-turns-"), env = { ...environment(dumps), FAKE_CLAUDE_MODE: "hang" };
    fixture = await launchVerificationServer(env);
    const { dataDir } = fixture.info;
    const bot = (await made("GET", "/api/bots")).bots[0];
    await waitForExit(fixture.child, { signal: "SIGTERM" });
    const { operation, request: undo } = committed();
    await restart(env);
    await made("POST", `/api/bots/${bot.id}/messages`, { text: "Long job", threadId: bot.threadId });
    await expect.poll(() => turnsIn(dumps).length, { timeout: hostTimeout(30_000) }).toBe(1);

    writeFileSync(join(dataDir, "test-clone-undo.json"), JSON.stringify({ operation, request: undo }));
    await expect.poll(() => recordOf().target.state, { timeout: hostTimeout(10_000), interval: 2 }).toBe("revoking");
    await waitForExit(child, { signal: "SIGKILL" });
    expect(recordOf().target.state, "the crash came before the proof").toBe("revoking");
    expect(existsSync(join(dataDir, "test-clone-undo-answer.json"))).toBe(false);

    // The fake engine follows its server down; this one stands for an engine that does not.
    const run = readdirSync(join(dataDir, "engine-runs")).find((tag) => !existsSync(join(dataDir, "engine-runs", tag, "clean")))!;
    const stray = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setTimeout(() => {}, 600000)"], { detached: true, stdio: "ignore", env: { PATH: process.env.PATH, SEIRA_ENGINE_TAG: run } });
    strays.push(stray);
    const stat = readFileSync(`/proc/${stray.pid}/stat`, "utf8");
    writeFileSync(join(dataDir, "engine-runs", run, `${stray.pid}.json`), JSON.stringify({ pid: stray.pid, start: stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19], at: Date.now() }));
    // Start times count in ticks of ten milliseconds, and only what is older than the new server is an earlier one's.
    await new Promise((resolve) => setTimeout(resolve, 100));

    await restart(env);
    expect((await request("POST", `/api/bots/${bot.id}/messages`, { text: "Hi", threadId: bot.threadId })).status).toBe(409);
    await expect.poll(() => recordOf().target.state, { timeout: hostTimeout(60_000), interval: 20 }).toBe("revoked");
    expect(alive(stray.pid!), "the proof came before the old engine was gone").toBe(false);
    expect(turnsIn(dumps).length).toBe(1);
    expect((await request("POST", `/api/bots/${bot.id}/messages`, { text: "Hi", threadId: bot.threadId })).status).toBe(409);
  }, hostTimeout(180_000));
});

it("finishes a resume that a restart cut off: only the automations that were on come back, and then the bots work", async () => {
  const dumps = folder("seira-undo-turns-"), env = environment(dumps);
  fixture = await launchVerificationServer(env);
  const bot = (await made("GET", "/api/bots")).bots[0];
  const routine = async (name: string, enabled: boolean) => (await made("POST", "/api/routines", { name, prompt: name, botId: bot.id, enabled, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 } })).routine;
  const [on, lost, off, stray] = [await routine("On", true), await routine("Lost", false), await routine("Off", false), await routine("Stray", true)];
  await waitForExit(fixture.child, { signal: "SIGTERM" });

  const source = here(), target = elsewhere();
  const { operation } = source.source.reserve(target.identity());
  const staged = target.target.stage({ operation, source: source.identity(), expiresAt: Date.now() + 3_600_000, busy: () => false });
  // "Lost" and "Stray" stand for a restore that stopped half way: one is not on again yet, one should not be on.
  commitWithData(target, operation, source.source.freeze(operation, { staged, busy: () => false, automations: () => [`routine:${on.id}`, `routine:${lost.id}`] }));
  source.source.resume(operation, await target.target.revoke(operation, source.source.undo(operation), calm));
  expect(recordOf().source.state).toBe("resuming");

  await restart(env);
  await expect.poll(() => recordOf().source.state, { timeout: hostTimeout(30_000), interval: 20 }).toBe("resumed");
  const enabled = Object.fromEntries((await made("GET", "/api/routines")).routines.map((one: { id: string; enabled: boolean }) => [one.id, one.enabled]));
  expect(enabled).toMatchObject({ [on.id]: true, [lost.id]: true, [off.id]: false, [stray.id]: false });
  expect((await request("POST", `/api/bots/${bot.id}/messages`, { text: "Hi", threadId: bot.threadId })).status).toBe(202);
  await expect.poll(() => turnsIn(dumps).length, { timeout: hostTimeout(30_000) }).toBeGreaterThan(0);
}, hostTimeout(120_000));
