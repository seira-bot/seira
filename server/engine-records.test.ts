import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ENGINE_RUNS_DIR, ENGINE_TAG_ENV, earlierEnginesGone, engineProcesses, engineRunTag, leftBehind, markEngineRunClean, mayStillRun, resetEngineRecordsForTest, startEngineRecords, stopEarlierEngines, type Listed } from "./engine-records.ts";
import { killCliTree, spawnCli } from "./procs.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const posix = process.platform !== "win32";
const folders: string[] = [];
const started: ChildProcess[] = [];
const strays: number[] = [];

afterEach(async () => {
  resetEngineRecordsForTest();
  for (const child of started.splice(0)) { try { process.kill(-child.pid!, "SIGKILL"); } catch {} }
  for (const pid of strays.splice(0)) { try { process.kill(pid, "SIGKILL"); } catch {} }
  for (const folder of folders.splice(0)) await removeTempDir(folder);
});

function dataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "seira-engine-records-"));
  folders.push(dir);
  return dir;
}

const startOf = (pid: number) => process.platform === "linux"
  ? (() => { const stat = readFileSync(`/proc/${pid}/stat`, "utf8"); return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]; })()
  : execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }).trim();
const running = (pid: number) => {
  try { return !execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim().startsWith("Z"); } catch { return false; }
};
/** The test process plays both servers, so the next one may not skip what started after it (startEngineRecords' cutoff). */
const sweep = (dir: string) => startEngineRecords(dir, () => {}, null);

/** An engine of an earlier server run: a session leader whose child outlives it in the background, as an MCP server does.
 * Both are node: macOS shows no environment of its own system programs (/bin/sleep), as it does of an engine's. */
async function leftover(dir: string, tag: string, server: { pid: number; start: string | null; boot?: string }, env: NodeJS.ProcessEnv = { [ENGINE_TAG_ENV]: tag }) {
  const pids = join(dir, `pids-${tag}`);
  const wait = `"${process.execPath}" -e "setTimeout(() => {}, 60000)"`;
  const engine = spawn("/bin/sh", ["-c", `${wait} & echo $! > "$0"; exec ${wait}`, pids], { detached: true, stdio: "ignore", env: { PATH: process.env.PATH, ...env } });
  started.push(engine);
  await vi.waitFor(() => expect(existsSync(pids) && readFileSync(pids, "utf8").trim()).toBeTruthy());
  const run = join(dir, ENGINE_RUNS_DIR, tag);
  mkdirSync(run, { recursive: true });
  writeFileSync(join(run, "server.json"), JSON.stringify(server));
  writeFileSync(join(run, `${engine.pid}.json`), JSON.stringify({ pid: engine.pid, start: startOf(engine.pid!) }));
  return { engine: engine.pid!, child: Number(readFileSync(pids, "utf8").trim()), run };
}

const DEAD_SERVER = { pid: 999_999_999, start: "gone" };

describe.skipIf(!posix)("engines an earlier server of this data folder left", () => {
  it("stops them and what they started, then forgets that run", async () => {
    const dir = dataDir();
    const left = await leftover(dir, "a".repeat(32), DEAD_SERVER);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    await startEngineRecords(dir, console.info, null);
    info.mockRestore();
    expect(running(left.engine)).toBe(false);
    expect(running(left.child)).toBe(false);
    expect(existsSync(left.run)).toBe(false);
  });

  it("stops a recorded engine by its start time even when its environment cannot be read", async () => {
    const dir = dataDir();
    const left = await leftover(dir, "b".repeat(32), DEAD_SERVER, {});
    await sweep(dir);
    expect(running(left.engine)).toBe(false);
    // Its child carries no tag: it is left alone.
    expect(running(left.child)).toBe(true);
  });

  it("leaves alone a run whose server still runs, a process that only took a recorded number, and a run it cannot judge", async () => {
    const dir = dataDir();
    const server = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
    started.push(server);
    const live = await leftover(dir, "c".repeat(32), { pid: server.pid!, start: startOf(server.pid!) });
    const stranger = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
    started.push(stranger);
    const run = join(dir, ENGINE_RUNS_DIR, "d".repeat(32));
    mkdirSync(run, { recursive: true });
    writeFileSync(join(run, "server.json"), JSON.stringify(DEAD_SERVER));
    writeFileSync(join(run, `${stranger.pid}.json`), JSON.stringify({ pid: stranger.pid, start: "an earlier process" }));
    const unjudged = join(dir, ENGINE_RUNS_DIR, "e".repeat(32));
    mkdirSync(unjudged, { recursive: true });
    await sweep(dir);
    expect(running(live.engine)).toBe(true);
    expect(running(live.child)).toBe(true);
    expect(running(stranger.pid!)).toBe(true);
    expect(existsSync(live.run)).toBe(true);
    expect(existsSync(unjudged)).toBe(true);
  });

  it("stops nothing of a run from another boot (a pid and start tick mean nothing across a reboot) and forgets it", async () => {
    const dir = dataDir();
    const left = await leftover(dir, "f".repeat(32), { ...DEAD_SERVER, boot: "an-earlier-boot" });
    await sweep(dir);
    expect(running(left.engine)).toBe(true);
    expect(running(left.child)).toBe(true);
    expect(existsSync(left.run)).toBe(false);
  });

  it("knows whether anything of an earlier server can still run, and says no more than that", async () => {
    expect([earlierEnginesGone(), await stopEarlierEngines(), engineProcesses()], "without records nothing is known").toEqual([false, false, null]);
    const dir = dataDir();
    const left = await leftover(dir, "a".repeat(32), DEAD_SERVER);
    await sweep(dir);
    expect(running(left.engine)).toBe(false);
    expect(earlierEnginesGone()).toBe(true);
  });

  it("isn't sure while a process of an earlier engine can't be recognised, and looks again", async () => {
    const dir = dataDir();
    const left = await leftover(dir, "b".repeat(32), DEAD_SERVER, {});
    await sweep(dir);
    expect(running(left.child)).toBe(true);
    expect(earlierEnginesGone()).toBe(false);
    process.kill(left.child, "SIGKILL");
    await vi.waitFor(() => expect(running(left.child)).toBe(false));
    expect(await stopEarlierEngines()).toBe(true);
    expect(earlierEnginesGone()).toBe(true);
  });

  it("isn't sure about a run it can't judge or a record it can't read", async () => {
    const dir = dataDir();
    mkdirSync(join(dir, ENGINE_RUNS_DIR, "e".repeat(32)), { recursive: true });
    await sweep(dir);
    expect(earlierEnginesGone()).toBe(false);
    resetEngineRecordsForTest();
    const other = dataDir(), run = join(other, ENGINE_RUNS_DIR, "d".repeat(32));
    mkdirSync(run, { recursive: true });
    writeFileSync(join(run, "server.json"), JSON.stringify(DEAD_SERVER));
    writeFileSync(join(run, "123.json"), "{");
    await sweep(other);
    expect(earlierEnginesGone()).toBe(false);
  });

  /** A run folder of an earlier server, with the records given. */
  function runFolder(dir: string, tag: string, server: object, records: Record<string, unknown> = {}): string {
    const run = join(dir, ENGINE_RUNS_DIR, tag);
    mkdirSync(run, { recursive: true });
    writeFileSync(join(run, "server.json"), JSON.stringify(server));
    for (const [name, record] of Object.entries(records)) writeFileSync(join(run, name), JSON.stringify(record));
    return run;
  }

  it("isn't sure while the server of an earlier run still runs, or may", async () => {
    for (const known of [true, false]) {
      const dir = dataDir(), server = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
      started.push(server);
      const run = runFolder(dir, "a".repeat(32), { pid: server.pid, start: known ? startOf(server.pid!) : null });
      await sweep(dir);
      expect([earlierEnginesGone(), existsSync(run)], known ? "alive" : "unknown").toEqual([false, true]);
      resetEngineRecordsForTest();
    }
  });

  it("isn't sure while one of several runs isn't proven gone, wherever it stands in the list", async () => {
    const tags = ["a", "b", "c"].map((letter) => letter.repeat(32));
    for (const unsure of tags) {
      const dir = dataDir();
      for (const tag of tags) runFolder(dir, tag, DEAD_SERVER, tag === unsure ? { "123.json": {} } : {});
      await sweep(dir);
      expect([earlierEnginesGone(), readdirSync(join(dir, ENGINE_RUNS_DIR)).filter((name) => tags.includes(name))], unsure[0]).toEqual([false, [unsure]]);
      resetEngineRecordsForTest();
    }
  });

  it.each([["names no process", { start: "1" }], ["has no start", { pid: 999_999_998 }]])("isn't sure about a record that %s", async (_what, record) => {
    const dir = dataDir();
    const run = runFolder(dir, "a".repeat(32), DEAD_SERVER, { "123.json": record });
    await sweep(dir);
    expect([earlierEnginesGone(), existsSync(run)]).toEqual([false, true]);
  });

  it("says so when an earlier engine does not stop, and keeps its record", async () => {
    const dir = dataDir(), log: string[] = [];
    const left = await leftover(dir, "a".repeat(32), DEAD_SERVER);
    const kill = process.kill.bind(process);
    const spy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => signal === 0 ? kill(pid, signal) : true);
    try { await startEngineRecords(dir, (line) => log.push(line), null); } finally { spy.mockRestore(); }
    expect([running(left.engine), earlierEnginesGone(), existsSync(left.run)]).toEqual([true, false, true]);
    expect(log.join("\n")).toContain("did not stop");
  });

  it("counts what this server started, a child that outlived its engine included", async () => {
    await sweep(dataDir());
    expect(engineProcesses()).toBe(0);
    const child = spawnCli("/bin/sh", ["-c", 'sleep 60 & echo $!'], { stdio: ["pipe", "pipe", "pipe"] });
    started.push(child);
    let said = "";
    child.stdout.on("data", (chunk) => { said += chunk; });
    await vi.waitFor(() => { expect(said.trim()).toMatch(/^\d+$/); expect(child.exitCode).toBe(0); });
    expect(engineProcesses()).toBe(1);
    process.kill(Number(said.trim()), "SIGKILL");
    await vi.waitFor(() => expect(engineProcesses()).toBe(0));
  });

  it("tags and records what this server starts, and forgets a record once its whole tree is stopped", async () => {
    const dir = dataDir();
    await sweep(dir);
    const tag = engineRunTag()!;
    expect(tag).toMatch(/^[0-9a-f]{32}$/);
    const child = spawnCli("/bin/sh", ["-c", `echo "$${ENGINE_TAG_ENV}"; exec sleep 60`], { stdio: ["pipe", "pipe", "pipe"] });
    started.push(child);
    let said = "";
    child.stdout.on("data", (chunk) => { said += chunk; });
    await vi.waitFor(() => expect(said.trim()).toBe(tag));
    const records = join(dir, ENGINE_RUNS_DIR, tag);
    expect(readdirSync(records)).toContain(`${child.pid}.json`);
    expect(await killCliTree(child, 500)).toBe(true);
    await vi.waitFor(() => expect(readdirSync(records)).not.toContain(`${child.pid}.json`));
  });
});

/** An engine this server starts with spawnCli: a background child in its own group (as an MCP server), and a daemon that
 * leaves for a session of its own (as an adb server, tmux or a dev server a bot starts on purpose). Both inherit the tag.
 * The daemon detaches as daemons do: a starter puts it in a new session and exits, so it is no longer below the engine.
 * (On Linux killCliTree stops every process still below the engine, whatever its session: sandbox helpers leave the
 * engine's group, procs.ts captureCliTree.) */
const ENGINE = `
const { spawn } = require("node:child_process");
const wait = ["-e", "setTimeout(() => {}, 60000)"];
const child = spawn(process.execPath, wait, { stdio: "ignore" });
const daemonize = "const d = require('node:child_process').spawn(process.execPath, " + JSON.stringify(wait) + ", { stdio: 'ignore', detached: true }); d.unref(); console.log(d.pid);";
const starter = spawn(process.execPath, ["-e", daemonize], { stdio: ["ignore", "pipe", "ignore"] });
let said = "";
starter.stdout.on("data", (chunk) => { said += chunk; });
// Written aside and renamed: the test reads the file as soon as it exists, and a plain write shows it empty first.
starter.on("close", () => {
  const fs = require("node:fs");
  fs.writeFileSync(process.argv[2] + ".tmp", JSON.stringify({ child: child.pid, daemon: Number(said.trim()) }));
  fs.renameSync(process.argv[2] + ".tmp", process.argv[2]);
});
setInterval(() => {}, 60000);
`;

describe.skipIf(!posix)("a daemon an engine started in a session of its own", () => {
  async function serverWithEngine(dir: string) {
    await sweep(dir);
    const tag = engineRunTag()!;
    const script = join(dir, "engine.cjs");
    const pids = join(dir, `engine-${tag}.json`);
    writeFileSync(script, ENGINE);
    const engine = spawnCli("/bin/sh", ["-c", `exec "${process.execPath}" "$0" "$1"`, script, pids], { stdio: ["pipe", "pipe", "pipe"] });
    started.push(engine);
    await vi.waitFor(() => expect(existsSync(pids)).toBe(true));
    const { child, daemon } = JSON.parse(readFileSync(pids, "utf8")) as { child: number; daemon: number };
    strays.push(child, daemon);
    const run = join(dir, ENGINE_RUNS_DIR, tag);
    return { tag, engine, child, daemon, run };
  }
  /** The server is gone: its process no longer runs (the test process keeps running, so its record says so). */
  const serverDied = (run: string) => {
    const server = JSON.parse(readFileSync(join(run, "server.json"), "utf8")) as Record<string, unknown>;
    writeFileSync(join(run, "server.json"), JSON.stringify({ ...server, pid: 999_999_999 }));
    resetEngineRecordsForTest();
  };

  it("counts as running, on this server and after a crash or a clean stop, until it ends", async () => {
    const dir = dataDir();
    const first = await serverWithEngine(dir);
    expect(await killCliTree(first.engine, 1_000)).toBe(true);
    expect(running(first.daemon)).toBe(true);
    expect(engineProcesses(), "on this server").toBe(1);
    serverDied(first.run);
    await sweep(dir);
    expect(earlierEnginesGone(), "after a crash").toBe(false);
    expect(running(first.daemon)).toBe(true);
    expect(existsSync(first.run)).toBe(true);
    process.kill(first.daemon, "SIGKILL");
    await vi.waitFor(() => expect(running(first.daemon)).toBe(false));
    expect(await stopEarlierEngines()).toBe(true);
    expect(existsSync(first.run)).toBe(false);
  });

  it("survives a clean restart: the server stopped its engine itself and the next start sweeps nothing", async () => {
    const dir = dataDir();
    const first = await serverWithEngine(dir);
    // As dispose does at shutdown: the engine's whole group, not what left it.
    expect(await killCliTree(first.engine, 1_000)).toBe(true);
    expect(running(first.child)).toBe(false);
    expect(markEngineRunClean(), "the daemon still runs").toBe(false);
    serverDied(first.run);
    await sweep(dir);
    expect(running(first.daemon)).toBe(true);
    expect(earlierEnginesGone()).toBe(false);
    expect(existsSync(first.run)).toBe(true);
  });

  it("is not marked clean while an engine of the run still runs", async () => {
    const dir = dataDir();
    const first = await serverWithEngine(dir);
    expect(markEngineRunClean()).toBe(false);
    expect(existsSync(join(first.run, "clean"))).toBe(false);
  });

  it("survives an unclean one, while the engine and the child still in its group are stopped", async () => {
    const dir = dataDir();
    const first = await serverWithEngine(dir);
    serverDied(first.run);
    await sweep(dir);
    expect(running(first.engine.pid!)).toBe(false);
    expect(running(first.child)).toBe(false);
    expect(running(first.daemon)).toBe(true);
    expect(earlierEnginesGone()).toBe(false);
    expect(existsSync(first.run)).toBe(true);
  });
});

describe.skipIf(!posix)("a job in a process group of its own that outlives its engine", () => {
  async function outlived(dir: string, prefix = "") {
    await sweep(dir);
    const engine = spawnCli("/bin/bash", ["-c", `set -m; ${prefix} "${process.execPath}" -e "setTimeout(() => {}, 60000)" & echo $!`], { stdio: ["pipe", "pipe", "pipe"] });
    started.push(engine);
    let said = "";
    engine.stdout.on("data", (chunk) => { said += chunk; });
    await vi.waitFor(() => { expect(said.trim()).toMatch(/^\d+$/); expect(engine.exitCode).toBe(0); });
    const job = Number(said.trim()), run = join(dir, ENGINE_RUNS_DIR, engineRunTag()!);
    strays.push(job);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    return { engine, job, run };
  }
  const crash = (run: string) => {
    const server = JSON.parse(readFileSync(join(run, "server.json"), "utf8")) as Record<string, unknown>;
    writeFileSync(join(run, "server.json"), JSON.stringify({ ...server, pid: 999_999_999 }));
    resetEngineRecordsForTest();
  };

  it("keeps the engine's record, so the next start stops the job before it says that nothing runs", async () => {
    const dir = dataDir();
    const { engine, job, run } = await outlived(dir);
    if (process.platform === "linux") expect(readdirSync(run)).toContain(`${engine.pid}.json`);
    crash(run);
    await sweep(dir);
    expect(earlierEnginesGone()).toBe(!running(job));
    if (process.platform === "linux") expect(running(job)).toBe(false);
  });

  it.skipIf(process.platform !== "linux")("is found by its session even without the tag, and left alone", async () => {
    const dir = dataDir();
    const { job, run } = await outlived(dir, "env -i");
    crash(run);
    await sweep(dir);
    expect([running(job), earlierEnginesGone(), existsSync(run)]).toEqual([true, false, true]);
  });

  it("isn't stopped after a clean stop either, and the run isn't marked clean while it runs", async () => {
    const dir = dataDir();
    const { job, run } = await outlived(dir);
    expect(markEngineRunClean()).toBe(false);
    expect(existsSync(join(run, "clean"))).toBe(false);
    crash(run);
    await sweep(dir);
    expect([running(job), earlierEnginesGone()]).toEqual([true, false]);
  });
});

describe("what of an earlier run is still running", () => {
  const tag = "a".repeat(32);
  /** A start as the system shows it: the start tick on Linux, ps's lstart elsewhere. */
  const at = (second: number) => process.platform === "linux" ? String(second) : new Date(2026, 10, 16, 10, 0, second).toString();
  const env = (value = tag) => new Map([[ENGINE_TAG_ENV, value]]);
  const row = (pid: number, extra: Partial<Listed> = {}): Listed => ({ pid, start: at(1), zombie: false, pgid: pid, sid: pid, env: env(), ...extra });
  const self = { pid: 1_000, tag: "b".repeat(32), start: at(30) };
  const leaders = new Map([[10, { start: at(1), at: null }]]);

  it("takes a recorded leader and the tagged processes in its group or session, and nothing in a session of its own", () => {
    const table = [
      row(10),
      row(11, { pgid: 10, sid: 10 }),
      row(12, { pgid: 12, sid: 10 }),
      row(13),
      row(14, { pgid: 10, sid: 10, env: env("c".repeat(32)) }),
      row(15, { pgid: 10, sid: 10, env: null }),
    ];
    expect(leftBehind(table, tag, leaders, self).sort()).toEqual([10, 11, 12]);
  });

  it("still takes a gone leader's group, but not the group of another process that now has that number", () => {
    expect(leftBehind([row(11, { pgid: 10, sid: 10 })], tag, leaders, self)).toEqual([11]);
    expect(leftBehind([row(10, { start: at(3), env: null }), row(11, { pgid: 10, sid: 10, start: at(4) })], tag, leaders, self)).toEqual([]);
  });

  it("never takes what started after this server, nor what carries this server's own tag", () => {
    expect(leftBehind([row(10, { start: at(40) }), row(11, { pgid: 10, sid: 10, start: at(41) })], tag, new Map([[10, { start: at(40), at: null }]]), self)).toEqual([]);
    expect(leftBehind([row(11, { pgid: 10, sid: 10, env: env(self.tag) })], tag, leaders, self)).toEqual([]);
  });

  it("may still run: what carries the tag anywhere, and anything in a leader's group or session, but no ended process", () => {
    const other = { pgid: 99, sid: 99, env: null };
    const left = (...table: Listed[]) => mayStillRun(table, tag, leaders, { pid: 1_000 });
    expect(left(row(10, { ...other })), "the leader").toEqual([10]);
    expect(left(row(11, { ...other, pgid: 10 })), "its group").toEqual([11]);
    expect(left(row(12, { ...other, sid: 10 })), "its session").toEqual([12]);
    expect(left(row(13, { ...other, env: env() })), "the tag").toEqual([13]);
    expect(left(row(14, { ...other, env: new Map([[ENGINE_TAG_ENV, tag], ["AGENT_BROWSER_DAEMON", "1"]]) })), "a daemon").toEqual([14]);
    expect(left(row(15, other), row(16, { ...other, env: env("c".repeat(32)) }), row(17, { zombie: true }), row(1_000), row(1))).toEqual([]);
    expect(left(row(10, { ...other, start: at(3) }), row(11, { ...other, pgid: 10, sid: 10 })), "another process has the leader's number").toEqual([]);
    if (process.platform === "linux") expect(mayStillRun([row(10, other)], tag, new Map([[10, { start: null, at: 1 }]]), { pid: 1_000 }), "a leader whose start isn't known").toEqual([10]);
    expect(mayStillRun([row(13)], null, leaders, { pid: 1_000 }), "no tag to look for").toEqual([]);
  });
});
