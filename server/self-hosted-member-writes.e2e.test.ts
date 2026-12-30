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
const TRUSTED = "trusted@example.test";

function people(url: string, dumps: string, botId: string, memberToken: string, adminToken: string, trustedToken: string) {
  const as = (token: string) => async (method: string, path: string, body?: unknown) => {
    const response = await fetch(url + path, { method, headers: { "content-type": "application/json", origin: url, authorization: `Bearer ${token}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const result = await response.json() as any;
    expect(response.ok, `${method} ${path}: ${response.status} ${JSON.stringify(result)}`).toBe(true);
    return result;
  };
  const member = as(memberToken), admin = as(adminToken), trusted = as(trustedToken);
  const seen = new Set<string>();
  /** Whether the engine ran the next turn that was asked this without a shell. */
  const confined = async (text: string): Promise<boolean> => {
    let argv: string[] = [];
    await expect.poll(() => {
      const next = readdirSync(dumps).filter((name) => name.endsWith(".json") && !seen.has(name)).map((name) => ({ name, turn: JSON.parse(readFileSync(join(dumps, name), "utf8")) as { argv: string[]; prompt?: unknown } }))
        .find(({ turn }) => JSON.stringify(turn.prompt ?? "").includes(text));
      if (next) seen.add(next.name);
      argv = next?.turn.argv ?? [];
      return argv.length > 0;
    }, { timeout: hostTimeout(30_000) }).toBe(true);
    return argv.includes("--restricted");
  };
  const idle = () => expect.poll(async () => (await admin("GET", "/api/bots")).bots.find((one: any) => one.id === botId).tasks.some((task: any) => task.busy), { timeout: hostTimeout(30_000) }).toBe(false);
  const words = (what: string) => `${what} ${randomUUID()}`;
  const routine = async (by: typeof admin, prompt: string, extra: object = {}) =>
    (await by("POST", "/api/routines", { name: "Count", prompt, botId, target: "bot", schedule: { type: "once", at: Date.now() + 86_400_000 }, ...extra })).routine.id as string;
  const run = async (by: typeof admin, id: string, prompt: string) => { await by("POST", `/api/routines/${id}/run`); const answer = await confined(prompt); await idle(); return answer; };
  /** The answer's status for a request that may be refused; no token: the app on the server itself. */
  const status = async (token: string | null, method: string, path: string, body: unknown) => (await fetch(url + path, { method, body: JSON.stringify(body),
    headers: { "content-type": "application/json", origin: url, ...(token ? { authorization: `Bearer ${token}` } : {}) } })).status;
  return { url, status, memberToken, adminToken, dumps, botId, member, admin, trusted, confined, idle, words, routine, run };
}

/** A self-hosted server with an admin and a member signed in, and one bot. */
async function shared(work: (at: Awaited<ReturnType<typeof people>>) => Promise<void>) {
  const dumps = mkdtempSync(join(tmpdir(), "self-hosted-writes-"));
  const parentEnv = { ...process.env, FAKE_CLAUDE_VERSION: "2.1.284", FAKE_CLAUDE_DUMP_DIR: dumps, FAKE_CLAUDE_TOOL_CALLS_FILE: join(dumps, "calls"), FAKE_CLAUDE_RELEASE: join(dumps, "release") };
  const fixture = await launchVerificationServer(parentEnv);
  const { url, dataDir } = fixture.info;
  let server: ChildProcess = fixture.child;
  let restarted = false;
  try {
    const bot = (await runControlSeira(["new-bot", "--name", "Scout", "--url", url]) as any).bot as { id: string };
    await waitForExit(server, { signal: "SIGTERM" });
    const configPath = join(dataDir, "config.json");
    writeFileSync(configPath, JSON.stringify({ ...JSON.parse(readFileSync(configPath, "utf8")), signIn: { admins: [ADMIN], members: [MEMBER, TRUSTED], trusted: [TRUSTED] } }, null, 2));
    const registry = new SessionRegistry({ file: join(dataDir, "sessions.json"), emailScopes: (email) => (email === ADMIN ? ["admin", "client"] : ["client"]) });
    const memberToken = registry.issue({ label: MEMBER, email: MEMBER, scopes: ["client"] }).token;
    const adminToken = registry.issue({ label: ADMIN, email: ADMIN, scopes: ["admin", "client"] }).token;
    const trustedToken = registry.issue({ label: TRUSTED, email: TRUSTED, scopes: ["client"] }).token;
    registry.close();
    const env = verificationServerEnvironment(parentEnv, dataDir, Number(new URL(url).port));
    const log = openSync(fixture.info.logPath, "a", 0o600);
    server = spawn(process.execPath, verificationServerArgs(env), { cwd: ROOT, env, stdio: ["ignore", log, log] });
    restarted = true;
    closeSync(log);
    await expect.poll(async () => {
      try { return (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
    }, { timeout: hostTimeout(30_000) }).toBe(true);

    await work(people(url, dumps, bot.id, memberToken, adminToken, trustedToken));
  } finally {
    if (restarted) await waitForExit(server, { signal: "SIGTERM" });
    await fixture.close();
    await removeTempDir(dumps);
  }
}

it("runs what a member rewords or schedules on a shared self-hosted server at the member's level", () => shared(async ({ botId, member, admin, confined, idle, words, routine, run }) => {
  // An admin's conversation runs at the bot's level until a member rewords a line in it.
  const threadId = (await admin("POST", `/api/bots/${botId}/tasks`, { title: "admin" })).task.threadId as string;
  const asked = words("asked");
  const line = (await admin("POST", `/api/bots/${botId}/messages`, { text: asked, threadId })).message.id as string;
  expect(await confined(asked)).toBe(false);
  await idle();
  const reworded = words("reworded");
  await member("POST", `/api/bots/${botId}/messages/${line}/edit`, { text: reworded, threadId });
  expect.soft(await confined(reworded), "a member's reworded line").toBe(true);
  await idle();
  const after = words("after");
  await admin("POST", `/api/bots/${botId}/messages`, { text: after, threadId });
  expect.soft(await confined(after), "the conversation after it").toBe(true);
  await idle();

  // A routine runs as whoever last wrote it, whoever starts it.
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
}), hostTimeout(120_000));

it("runs a member's steps at the member's level, whoever links, switches or starts them", () => shared(async ({ dumps, botId, member, admin, trusted, confined, idle, words, routine, run }) => {
  const second = (await admin("POST", "/api/bots", { name: "Writer" })).bot.id as string;
  const steps = (...instructions: string[]) => ({ name: "Steps", steps: instructions.map((instruction, at) => ({ id: `s${at}`, kind: "bot", botId: at ? second : botId, instruction, position: { x: 0, y: 0 } })),
    connections: instructions.slice(1).map((_, at) => ({ id: `c${at}`, from: `s${at}`, to: `s${at + 1}` })) });

  // An admin's routine runs a workflow that a member saved last, until an admin saves the steps.
  const first = words("admin step"), { workflow } = await admin("POST", "/api/workflows", steps(first));
  const linked = await routine(admin, "unused", { workflowId: workflow.id });
  expect(await run(admin, linked, first)).toBe(false);
  const changed = words("member step");
  await member("PATCH", `/api/workflows/${workflow.id}`, steps(changed));
  expect.soft(await run(admin, linked, changed), "an admin's routine with a member's steps").toBe(true);
  const back = words("admin step again");
  await admin("PATCH", `/api/workflows/${workflow.id}`, steps(back));
  expect.soft(await run(admin, linked, back), "the admin's steps again").toBe(false);

  // Nobody takes a member's words over with a save that keeps them: the app sends them back with any other change.
  const kept = words("kept member step"), theirs = (await member("POST", "/api/workflows", steps(kept))).workflow.id as string;
  const theirsId = await routine(trusted, "unused", { workflowId: theirs });
  const moved = steps(kept);
  moved.steps[0]!.position = { x: 40, y: 40 };
  for (const by of [admin, trusted]) await by("PATCH", `/api/workflows/${theirs}`, moved);
  expect.soft(await run(trusted, theirsId, kept), "a trusted user's routine with a member's steps, moved").toBe(true);
  const unlinked = (await admin("GET", "/api/routines")).routines.find((one: any) => one.id === theirsId).prompt as string;
  await admin("PATCH", `/api/routines/${theirsId}`, { workflowId: null, prompt: unlinked });
  await trusted("PATCH", `/api/routines/${theirsId}`, { name: "Renamed", prompt: unlinked });
  await admin("PATCH", `/api/routines/${theirsId}`, { prompt: unlinked, schedule: { type: "once", at: Date.now() + 90_000_000 } });
  expect.soft(await run(admin, theirsId, kept), "the steps back as instructions").toBe(true);

  // An admin who only turns a member's routine into steps, or switches it off and on, did not write it.
  const own = words("member words"), ownId = await routine(member, own);
  const made = (await admin("POST", "/api/workflows/from-start", { kind: "routine", id: ownId })).workflow.id as string;
  for (const enabled of [false, true]) await admin("POST", `/api/workflows/${made}/switch`, { enabled });
  expect.soft(await run(admin, ownId, own), "a member's words turned into steps").toBe(true);

  const mine = words("admin rewrote");
  await admin("PATCH", `/api/workflows/${made}`, steps(mine));
  expect.soft(await run(admin, ownId, mine), "those steps after an admin rewrote them").toBe(false);

  // A user's own routine and workflow: another time or name keeps them theirs, new steps by an admin take over both.
  const all = words("all hers"), whole = (await member("POST", "/api/workflows", steps(all))).workflow.id as string;
  const wholeId = await routine(member, "unused", { workflowId: whole });
  await admin("PATCH", `/api/routines/${wholeId}`, { name: "Renamed" });
  expect.soft(await run(admin, wholeId, all), "a member's routine and steps, renamed").toBe(true);
  const taken = words("all taken over");
  await admin("PATCH", `/api/workflows/${whole}`, steps(taken));
  expect.soft(await run(admin, wholeId, taken), "after an admin rewrote the steps").toBe(false);

  // An admin who puts deleted steps back did not write them.
  const undone = words("deleted and put back"), before = (await member("POST", "/api/workflows", steps(undone))).workflow;
  await admin("DELETE", `/api/workflows/${before.id}`);
  const again = (await admin("POST", "/api/workflows", { name: before.name, steps: before.steps, connections: before.connections })).workflow.id as string;
  expect.soft(await run(admin, await routine(admin, "unused", { workflowId: again }), undone), "steps an admin put back").toBe(true);

  // Steps that a running workflow has still to do stay the member's when an admin saves others and the routine goes.
  const one = words("first of two"), two = words("second of two"), both = (await member("POST", "/api/workflows", { ...steps(one, two) })).workflow;
  const bothId = await routine(member, "unused", { workflowId: both.id });
  writeFileSync(join(dumps, "calls"), JSON.stringify([{ name: "Read", hold: true }]));
  await admin("POST", `/api/routines/${bothId}/run`);
  expect.soft(await confined(one), "the first step").toBe(true);
  await admin("PATCH", `/api/workflows/${both.id}`, steps(words("admin one"), words("admin two")));
  await member("DELETE", `/api/routines/${bothId}`);
  writeFileSync(join(dumps, "calls"), "[]");
  writeFileSync(join(dumps, "release"), "");
  expect.soft(await confined(two), "the step after the save").toBe(true);
  await idle();
}), hostTimeout(120_000));

it("lets only an admin change what every conversation carries", () => shared(async ({ status, memberToken, adminToken, botId, member, admin }) => {
  for (const patch of [{ soul: "New" }, { memberInstructions: "New" }, { title: "New" }, { description: "New" }, { name: "New" }]) {
    expect.soft(await status(memberToken, "PATCH", `/api/bots/${botId}/profile`, patch), JSON.stringify(patch)).toBe(403);
    expect.soft(await status(adminToken, "PATCH", `/api/bots/${botId}/profile`, patch), JSON.stringify(patch)).toBe(200);
  }
  await member("PATCH", `/api/bots/${botId}/profile`, { name: "New", mascotFaceColor: "black" });

  const room = (await admin("POST", "/api/groups", { name: "Team", memberIds: [botId], setup: { bulletin: "Ours", defaultResponder: { kind: "member", botId } } })).group.id as string;
  expect.soft(await status(memberToken, "PATCH", `/api/groups/${room}`, { bulletin: "Theirs" })).toBe(403);
  expect.soft(await status(adminToken, "PATCH", `/api/groups/${room}`, { bulletin: "New" })).toBe(200);
  await member("PATCH", `/api/groups/${room}`, { name: "Team two", bulletin: "New" });

  const setup = (bulletin: string) => ({ name: "Theirs", memberIds: [botId], setup: { bulletin, defaultResponder: { kind: "member", botId } } });
  expect.soft(await status(memberToken, "POST", "/api/groups", setup("Theirs"))).toBe(403);
  expect.soft(await status(memberToken, "POST", "/api/groups", setup(""))).toBe(201);
}), hostTimeout(120_000));
