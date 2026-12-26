// Upgrade check: data written by one release is opened by the next one, then by the older one again, after a
// forced stop, and from a backup. Fake engine, made-up data, loopback only.
//   node upgrade-check.mjs <older checkout> <newer checkout> <evidence folder>
import { spawn } from "node:child_process";
import { closeSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

const [olderRoot, newerRoot, evidence] = process.argv.slice(2).map((path) => resolve(path));
const load = (root, path) => import(pathToFileURL(join(root, path)).href);
const version = (root) => JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
const older = { root: olderRoot, name: version(olderRoot), harness: await load(olderRoot, "scripts/control-seira.ts") };
const newer = { root: newerRoot, name: version(newerRoot), harness: await load(newerRoot, "scripts/control-seira.ts") };
const { freePortBlock } = await load(newerRoot, "server/testing/ports.ts");

const port = await freePortBlock([0, 1]);
const url = `http://127.0.0.1:${port}`;
const home = mkdtempSync(join(tmpdir(), "up-"));
const backup = `${home}-backup`;
const serverLog = join(evidence, "server.log");
mkdirSync(evidence, { recursive: true });
mkdirSync(join(home, "tmp"), { recursive: true });
writeFileSync(join(home, "config.json"), JSON.stringify({ language: "en", instances: { claude: {
  driver: "claudeAgent", displayName: "Verification fixture", config: { cli: join(olderRoot, "server", "testing", "fake-claude-cli.ts") },
} } }, null, 2));

const results = [];
const check = (step, name, ok, detail = "") => {
  results.push({ step, name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} [${step}] ${name}${detail ? ` :: ${detail}` : ""}`);
};
const note = (step, text) => console.log(`NOTE [${step}] ${text}`);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function api(method, path, body) {
  const response = await fetch(url + path, {
    method, headers: { "content-type": "application/json", origin: url },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} -> ${response.status} ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function until(what, read, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    try {
      const value = await read();
      if (value) return value;
      last = undefined;
    } catch (error) {
      last = error;
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}${last ? `: ${last.message}` : ""}`);
    await sleep(250);
  }
}

let child;
const exited = () => child.exitCode !== null || child.signalCode !== null;
async function start(build, mode = "happy") {
  const env = build.harness.verificationServerEnvironment({ ...process.env, FAKE_CLAUDE_MODE: mode }, home, port);
  const log = openSync(serverLog, "a");
  writeFileSync(log, `\n===== start ${build.name} (${mode}) ${new Date().toISOString()}\n`);
  child = spawn(process.execPath, build.harness.verificationServerArgs(env), { cwd: build.root, env, stdio: ["ignore", log, log] });
  closeSync(log);
  await until(`${build.name} to be healthy`, async () => {
    if (exited()) throw new Error(`server ${build.name} exited with ${child.exitCode ?? child.signalCode}`);
    return (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) })).ok;
  });
}
async function stop(signal = "SIGTERM") {
  if (!child || exited()) return { code: child?.exitCode, signal: child?.signalCode, forced: false };
  const gone = new Promise((done) => child.once("exit", done));
  child.kill(signal);
  let forced = false;
  const timer = setTimeout(() => { forced = true; child.kill("SIGKILL"); }, 20_000);
  await gone;
  clearTimeout(timer);
  return { code: child.exitCode, signal: child.signalCode, forced };
}

const bots = async () => (await api("GET", "/api/bots?messages=0")).bots;
const messages = async (threadId) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).messages;
const idle = () => until("every bot to be idle", async () => (await bots()).every((bot) => !bot.busy));
async function say(bot, text) {
  const replies = async () => (await messages(bot.threadId)).filter((message) => message.role === "bot").length;
  const before = await replies();
  await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text });
  await until(`a reply to "${text}"`, async () => (await replies()) > before);
  await idle();
}

/** Everything the check compares, keyed by kind and id, read through the public API only. */
async function read(owned) {
  const seen = new Map();
  const threads = new Set();
  for (const bot of await bots()) {
    seen.set(`bot:${bot.id}`, { name: bot.name, threadId: bot.threadId });
    threads.add(bot.threadId);
    for (const task of bot.tasks ?? []) threads.add(task.threadId);
  }
  const routines = await api("GET", "/api/routines");
  for (const routine of routines.routines) {
    // A one-time routine switches itself off once it has run, so only its definition is compared.
    seen.set(`routine:${routine.id}`, { name: routine.name, prompt: routine.prompt, botId: routine.botId, schedule: routine.schedule });
  }
  for (const run of routines.runs) {
    seen.set(`run:${run.id}`, { routineId: run.routineId, status: run.status });
    if (run.threadId) threads.add(run.threadId);
  }
  for (const threadId of threads) {
    for (const message of await messages(threadId)) {
      seen.set(`message:${threadId}/${message.id}`, { role: message.role, kind: message.kind, text: message.text ?? null });
    }
  }
  for (const id of owned.bots) seen.set(`memory:${id}`, (await api("GET", `/api/bots/${id}/memory`)).text);
  for (const id of owned.boards) {
    const board = await api("GET", `/api/whiteboards/${id}`);
    seen.set(`whiteboard:${id}`, { elements: board.elements });
  }
  for (const entry of (await api("GET", "/api/notifications")).notifications) {
    seen.set(`notification:${entry.id}`, { kind: entry.kind, botId: entry.botId, threadId: entry.threadId, title: entry.title, body: entry.body, read: entry.read });
  }
  return seen;
}

/** Waits until nothing is running and two reads in a row agree. */
async function settled(owned) {
  let previous;
  return until("the data to settle", async () => {
    await idle();
    const { runs } = await api("GET", "/api/routines");
    if (runs.some((run) => run.status === "queued" || run.status === "running" || run.report?.state === "pending")) return undefined;
    await sleep(2_000);
    const now = await read(owned);
    const same = previous && isDeepStrictEqual([...previous], [...now]);
    previous = now;
    return same ? now : undefined;
  }, 120_000);
}

const counts = (seen) => [...seen.keys()].reduce((all, key) => ({ ...all, [key.split(":")[0]]: (all[key.split(":")[0]] ?? 0) + 1 }), {});
function intact(step, name, before, after) {
  const lost = [...before.keys()].filter((key) => !after.has(key));
  const changed = [...before.keys()].filter((key) => after.has(key) && !isDeepStrictEqual(before.get(key), after.get(key)));
  const detail = lost.length || changed.length
    ? `lost ${lost.length} ${JSON.stringify(lost.slice(0, 5))}, changed ${changed.length} ${JSON.stringify(changed.slice(0, 5).map((key) => ({ key, before: before.get(key), after: after.get(key) })))}`.slice(0, 1500)
    : `${before.size} items ${JSON.stringify(counts(before))}`;
  check(step, name, !lost.length && !changed.length, detail);
}
const format = () => existsSync(join(home, "data-format.json")) ? readFileSync(join(home, "data-format.json"), "utf8").trim() : "no data-format.json";
const runsOf = async (routineId) => (await api("GET", "/api/routines")).runs.filter((run) => run.routineId === routineId);

async function phase(step, run) {
  try {
    await run();
  } catch (error) {
    check(step, "step finished", false, String(error.message ?? error).slice(0, 800));
  } finally {
    ended = await stop();
    note(step, `data format on disk: ${format()}`);
  }
}

const owned = { bots: [], boards: [] };
let pepper, scout, hourly, once, seeded, upgraded, ended;

await phase("2 seed older", async () => {
  await start(older);
  for (const name of ["Pepper", "Scout"]) {
    const { bot } = await api("POST", "/api/bots", { name });
    owned.bots.push(bot.id);
  }
  [pepper, scout] = owned.bots.map((id) => ({ id }));
  for (const bot of await bots()) {
    const mine = [pepper, scout].find((each) => each.id === bot.id);
    if (mine) mine.threadId = bot.threadId;
  }
  await say(pepper, "Made-up note one: the parcel count is 12.");
  await say(scout, "Made-up note two: the meeting room is blue.");
  await api("PUT", `/api/bots/${pepper.id}/memory`, { text: "- The made-up parcel count is 12.\n" });
  const board = await api("POST", "/api/whiteboards", { threadId: pepper.threadId, title: "Upgrade board" });
  owned.boards.push(board.id);
  await api("POST", `/api/whiteboards/${board.id}/write`, { ops: [{ op: "add", element: { id: "s1", type: "sticky", x: 0, y: 0, w: 120, h: 80, text: "made-up sticky", color: "yellow" } }] });
  hourly = (await api("POST", "/api/routines", { name: "Hourly check", prompt: "Reply with one line.", botId: scout.id, schedule: { type: "interval", everyMinutes: 1_440, anchorAt: Date.now() + 6 * 3_600_000 } })).routine;
  const { run } = await api("POST", `/api/routines/${hourly.id}/run`);
  await until("the manual routine run", async () => (await runsOf(hourly.id)).some((each) => each.id === run.id && each.status === "completed"));
  await settled(owned);
  const first = (await api("GET", "/api/notifications")).notifications[0];
  if (first) await api("POST", `/api/notifications/${first.id}/read`);
  // Falls due while no server is running, so the newer release has to run it once.
  once = (await api("POST", "/api/routines", { name: "One reminder", prompt: "Reply with one line.", botId: pepper.id, schedule: { type: "once", at: Date.now() + 45_000 } })).routine;
  seeded = await settled(owned);
  const kinds = counts(seeded);
  check("2 seed older", "every kind of data exists", ["bot", "message", "routine", "run", "memory", "whiteboard", "notification"].every((kind) => kinds[kind]) && (await runsOf(once.id)).length === 0, JSON.stringify(kinds));
});

if (seeded) {
  cpSync(home, backup, { recursive: true, filter: (path) => { const stat = lstatSync(path); return stat.isFile() || stat.isDirectory() || stat.isSymbolicLink(); } });
  check("3 backup", "older release stopped cleanly and the folder was copied", !ended.forced && (ended.code === 0 || ended.signal === "SIGTERM") && existsSync(join(backup, "config.json")), JSON.stringify(ended));
  await sleep(Math.max(0, once.schedule.at - Date.now()) + 2_000);

  await phase("4 upgrade", async () => {
    await start(newer);
    check("4 upgrade", "newer release is healthy on the older data", true);
    await until("the overdue one-time run", async () => (await runsOf(once.id)).some((run) => run.status === "completed"));
    await settled(owned);
    await sleep(20_000);
    const after = await settled(owned);
    intact("4 upgrade", "all older data reads the same, old notifications included", seeded, after);
    check("4 upgrade", "the overdue one-time routine ran exactly once", (await runsOf(once.id)).length === 1, `${(await runsOf(once.id)).length} run(s)`);
    check("4 upgrade", "the routine that already ran did not run again", (await runsOf(hourly.id)).length === 1, `${(await runsOf(hourly.id)).length} run(s)`);
    await say(pepper, "Made-up note three, sent after the upgrade.");
    check("4 upgrade", "a new message is sent and answered", true);
    upgraded = await settled(owned);
  });

  if (upgraded) {
    await phase("5 roll back", async () => {
      await start(older);
      check("5 roll back", "older release opens the folder the newer one used", true);
      const after = await settled(owned);
      intact("5 roll back", "nothing is lost, including what the newer release wrote", upgraded, after);
      check("5 roll back", "no routine ran again", (await runsOf(once.id)).length === 1 && (await runsOf(hourly.id)).length === 1);
      await say(scout, "Made-up note four, sent after rolling back.");
      check("5 roll back", "a new message is sent and answered", true);
      upgraded = await settled(owned);
    });

    await phase("6 forced stop", async () => {
      await start(newer, "hang");
      const text = "Made-up note five, being answered when the server is killed.";
      await api("POST", `/api/bots/${pepper.id}/messages`, { threadId: pepper.threadId, text });
      let accepted = 0;
      const burst = Array.from({ length: 40 }, (_, index) => api("POST", `/api/bots/${scout.id}/messages`, { threadId: scout.threadId, text: `Made-up burst ${index}` }).then(() => { accepted += 1; }, () => {}));
      await until("some of the burst to be accepted", async () => accepted >= 3, 20_000).catch(() => {});
      const killed = await stop("SIGKILL");
      const atKill = accepted;
      await Promise.all(burst);
      note("6 forced stop", `killed with ${JSON.stringify(killed)} after ${atKill} of 40 burst messages were accepted`);
      await start(newer);
      check("6 forced stop", "newer release is healthy again after being killed", true);
      const after = await settled(owned);
      intact("6 forced stop", "data from before the kill is intact", upgraded, after);
      check("6 forced stop", "the accepted message that was being answered is still there", (await messages(pepper.threadId)).some((message) => message.text === text));
      note("6 forced stop", `burst messages present after restart: ${(await messages(scout.threadId)).filter((message) => String(message.text).startsWith("Made-up burst")).length}`);
      await say(pepper, "Made-up note six, sent after the forced stop.");
      check("6 forced stop", "a new message is sent and answered", true);
    });
  }

  await phase("6 restore", async () => {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    cpSync(backup, home, { recursive: true });
    await start(older);
    check("6 restore", "older release opens the restored backup", true);
    const after = await settled(owned);
    intact("6 restore", "the restored data matches what was backed up", seeded, after);
  });
}

await stop();
const failed = results.filter((result) => !result.ok);
const summary = [`## Upgrade check ${older.name} -> ${newer.name}`, "", "| Step | Check | Result |", "|---|---|---|",
  ...results.map((result) => `| ${result.step} | ${result.name} | ${result.ok ? "pass" : "FAIL"} |`), "", `${results.length - failed.length} passed, ${failed.length} failed.`].join("\n");
writeFileSync(join(evidence, "results.json"), JSON.stringify(results, null, 2));
if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`, { flag: "a" });
console.log(`TOTAL ${results.length - failed.length} passed, ${failed.length} failed`);
process.exit(failed.length || !upgraded ? 1 : 0);
