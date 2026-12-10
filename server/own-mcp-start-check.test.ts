import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { captureRecentLog } from "./recent-log.ts";
import { RECHECK_MS, createOwnMcpStartCheck, ownMcpLaunch, seiraMounts, startEnvironment, startFailure, type OwnMcpLaunch } from "./own-mcp-start-check.ts";
import { SPAWNED_PROXIES } from "./proxy-paths.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function script(source: string, env: Record<string, string> = {}): OwnMcpLaunch & { dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "own-mcp-start-"));
  dirs.push(dir);
  const file = join(dir, "server.mjs");
  writeFileSync(file, source);
  return { command: process.execPath, args: [file], env, dir };
}

const FAKE_KEY = `sk-ant-api03-${"f".repeat(40)}`;
const FAKE_HOME = "/home/fictional-person";
const INIT_RESULT = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "x", version: "1" } };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** Answers like the agents proxy: later than the request, and it exits once its input ends. */
const ANSWERS_LATER = `
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync(process.env.PID_FILE, String(process.pid));
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const frame = JSON.parse(line);
  setTimeout(() => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: JSON.parse(process.env.RESULT) }) + "\\n"), 200);
});
rl.on("close", () => process.exit(0));
`;

/** Answers the first request with FRAME and keeps running. */
const ANSWERS_WITH_FRAME = `process.stdin.once("data", () => process.stdout.write(process.env.FRAME + "\\n")); setInterval(() => {}, 1000);`;

describe("ownMcpLaunch", () => {
  const exec = "C:\\Program Files\\Seira\\Seira.exe";

  it("takes a Seira proxy started with Seira's own executable", () => {
    const mount = { command: exec, args: [SPAWNED_PROXIES.harnessMcp, "browser"], env: { ELECTRON_RUN_AS_NODE: "1", SEIRA_HARNESS_URL: "http://127.0.0.1:1" } };
    expect(ownMcpLaunch(mount, exec, {})).toEqual(mount);
  });

  it("leaves out a person's server, a gate, the remote proxy, an HTTP mount and another program", () => {
    expect(ownMcpLaunch({ command: exec, args: ["C:\\tools\\server.js"], env: {} }, exec, {})).toBeNull();
    expect(ownMcpLaunch({ command: exec, args: [SPAWNED_PROXIES.mcpGate], env: { SEIRA_GATE_UPSTREAM: "{}" } }, exec, {})).toBeNull();
    expect(ownMcpLaunch({ command: exec, args: [SPAWNED_PROXIES.mcpRemote], env: {} }, exec, {})).toBeNull();
    expect(ownMcpLaunch({ type: "http", url: "http://127.0.0.1:1/api/internal/mcp-http/browser" }, exec, {})).toBeNull();
    expect(ownMcpLaunch({ command: "npx", args: [SPAWNED_PROXIES.agents], env: {} }, exec, {})).toBeNull();
  });
});

describe("seiraMounts and startEnvironment", () => {
  it("drops every mount a bot or its project folder brought, even one shaped like Seira's", () => {
    const own = { command: process.execPath, args: [SPAWNED_PROXIES.harnessMcp, "data"], env: {} };
    expect(seiraMounts({ data: own, lookalike: own, notes: { command: "npx", args: [] } }, new Set(["lookalike", "notes"]))).toEqual({ data: own });
  });

  it("keeps only what a process needs to start", () => {
    expect(startEnvironment({ PATH: "/bin", SystemRoot: "C:\\Windows", ANTHROPIC_API_KEY: FAKE_KEY, CLAUDE_CONFIG_DIR: FAKE_HOME, EMPTY: undefined }))
      .toEqual({ PATH: "/bin", SystemRoot: "C:\\Windows" });
  });
});

describe("startFailure", () => {
  it("waits for a server that answers later, and leaves no process behind", async () => {
    const launch = script(ANSWERS_LATER);
    const pidFile = join(launch.dir, "pid");
    expect(await startFailure({ ...launch, env: { PID_FILE: pidFile, RESULT: JSON.stringify(INIT_RESULT) } })).toBeNull();
    expect(alive(Number(readFileSync(pidFile, "utf8")))).toBe(false);
  });

  it("stops a silent server before it settles", async () => {
    const launch = script(`import { writeFileSync } from "node:fs"; writeFileSync(process.env.PID_FILE, String(process.pid)); setInterval(() => {}, 1000);`);
    const pidFile = join(launch.dir, "pid");
    expect(await startFailure({ ...launch, env: { PID_FILE: pidFile } }, { timeoutMs: 1_500 })).toBe("timeout");
    expect(alive(Number(readFileSync(pidFile, "utf8")))).toBe(false);
  });

  it("gives the exit code and the error codes it printed, and none of its text", async () => {
    const outcome = await startFailure(script(
      `process.stderr.write("Error: Cannot find module '${FAKE_HOME}/x' key ${FAKE_KEY}\\n  code: 'MODULE_NOT_FOUND'\\nERROR EPERM SECRETWORD ERR_MADE_UP\\n"); process.exit(3);`,
    ));
    expect(outcome).toBe("exit:3 stderr:MODULE_NOT_FOUND stderr:EPERM");
  });

  it("names a program that cannot be started by its code alone", async () => {
    expect(await startFailure({ command: join(tmpdir(), "no-such-seira-program"), args: [], env: {} })).toBe("spawn-error:ENOENT");
  });

  it("takes only a full initialize result as started", async () => {
    const answer = (frame: unknown) => startFailure({ ...script(ANSWERS_WITH_FRAME), env: { FRAME: JSON.stringify(frame) } });
    expect(await answer({ jsonrpc: "2.0", id: 1, result: INIT_RESULT })).toBeNull();
    expect(await answer({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: `unreachable ${FAKE_KEY}` } })).toBe("init-error:-32000");
    expect(await answer({ jsonrpc: "2.0", id: 1, result: {} })).toBe("init-invalid");
    expect(await answer({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18" } })).toBe("init-invalid");
    expect(await answer({ jsonrpc: "2.0", id: 1, result: { ...INIT_RESULT, serverInfo: {} } })).toBe("init-invalid");
    expect(await answer({ jsonrpc: "2.0", id: 1, result: { ...INIT_RESULT, serverInfo: { name: "x" } } })).toBe("init-invalid");
    expect(await answer({ jsonrpc: "2.0", id: 1, result: { ...INIT_RESULT, protocolVersion: "latest" } })).toBe("init-invalid");
  });

  it("ignores an answer with another id", async () => {
    const otherId = script(`process.stdin.once("data", () => process.stdout.write(process.env.FRAME + "\\n", () => process.exit(7)));`);
    expect(await startFailure({ ...otherId, env: { FRAME: JSON.stringify({ jsonrpc: "2.0", id: 2, result: INIT_RESULT }) } })).toBe("exit:7");
  });

  it("starts the server with only the environment it is given and the mount's own", async () => {
    const launch = script(`process.stderr.write((process.env.FROM_LAUNCH === "1" && process.env.FROM_MOUNT === "1" && !process.env.FROM_SERVER) ? "EACCES" : "ENOENT"); process.exit(1);`, { FROM_MOUNT: "1" });
    process.env.FROM_SERVER = "1";
    try {
      expect(await startFailure(launch, { baseEnv: { FROM_LAUNCH: "1" } })).toBe("exit:1 stderr:EACCES");
    } finally {
      delete process.env.FROM_SERVER;
    }
  });
});

describe("createOwnMcpStartCheck", () => {
  const exec = process.execPath;
  const servers = {
    agents: { command: exec, args: [SPAWNED_PROXIES.agents], env: {} },
    data: { command: exec, args: [SPAWNED_PROXIES.harnessMcp, "data"], env: {} },
    notes: { command: "npx", args: ["-y", "notes-mcp"], env: {} },
  };

  it("checks each of Seira's own failed servers once, with the start environment, and logs a fixed line", async () => {
    let clock = 0;
    const lines: string[] = [], checked: string[] = [];
    const check = createOwnMcpStartCheck({
      now: () => clock,
      boxed: () => false,
      console: { warn: (line: string) => lines.push(line) },
      check: async (launch, baseEnv) => {
        expect(baseEnv).toEqual({ PATH: "/bin" });
        checked.push(launch.args[0]!);
        return launch.args[0] === SPAWNED_PROXIES.agents ? "exit:1 stderr:MODULE_NOT_FOUND" : null;
      },
    });
    const launchEnv = { PATH: "/bin", ANTHROPIC_API_KEY: FAKE_KEY, UNSET: undefined };
    check.engineFailed("Claude Code", ["agents", "data", "notes", "missing"], servers, launchEnv);
    check.engineFailed("Claude Code", ["agents"], servers, launchEnv);
    await check.settled();
    expect(checked).toEqual([SPAWNED_PROXIES.agents, SPAWNED_PROXIES.harnessMcp]);
    expect(lines).toEqual([
      `[mcp] Seira's own "agents" server does not start (Claude Code reported it failed): exit:1 stderr:MODULE_NOT_FOUND`,
      `[mcp] Claude Code could not start Seira's own "data" server, but it starts when Seira runs it`,
    ]);
    clock += RECHECK_MS - 1;
    check.engineFailed("Claude Code", ["agents"], servers, launchEnv);
    await check.settled();
    expect(checked).toHaveLength(2);
    clock += 1;
    check.engineFailed("Claude Code", ["agents"], servers, launchEnv);
    await check.settled();
    expect(checked).toHaveLength(3);
  });

  it("logs a fixed code when the check itself fails", async () => {
    const lines: string[] = [];
    const check = createOwnMcpStartCheck({ boxed: () => false, console: { warn: (line: string) => lines.push(line) }, check: async () => { throw new Error(`boom ${FAKE_KEY} ${FAKE_HOME}`); } });
    check.engineFailed("Claude Code", ["agents"], servers, {});
    await check.settled();
    expect(lines).toEqual([`[mcp] Seira's own "agents" server does not start (Claude Code reported it failed): check-error`]);
  });

  it("writes only the fixed line to the console and the recent log that bug reports carry", async () => {
    const printed: string[] = [];
    const target = { warn: (...args: unknown[]) => { printed.push(args.join(" ")); }, error: () => {} };
    const retained = captureRecentLog(target);
    const check = createOwnMcpStartCheck({ boxed: () => false, console: target, check: async () => { throw new Error(`boom ${FAKE_KEY} ${FAKE_HOME}`); } });
    check.engineFailed("Claude Code", ["agents"], servers, { ANTHROPIC_API_KEY: FAKE_KEY });
    await check.settled();
    const line = `[mcp] Seira's own "agents" server does not start (Claude Code reported it failed): check-error`;
    expect(printed).toEqual([line]);
    expect(retained()).toHaveLength(1);
    expect(retained()[0]!.endsWith(` warn ${line}`)).toBe(true);
  });

  it("starts nothing while the bot box runs", async () => {
    const checked: string[] = [];
    const check = createOwnMcpStartCheck({ boxed: () => true, console: { warn: () => {} }, check: async (launch) => { checked.push(launch.command); return null; } });
    check.engineFailed("Claude Code", ["agents"], servers, {});
    await check.settled();
    expect(checked).toEqual([]);
  });

  it("starts a real Seira proxy through a mount Seira made, and logs that it starts", async () => {
    const lines: string[] = [];
    const check = createOwnMcpStartCheck({ boxed: () => false, console: { warn: (line: string) => lines.push(line) } });
    const mounts = seiraMounts({ data: { command: exec, args: [SPAWNED_PROXIES.harnessMcp, "data"], env: { SEIRA_HARNESS_URL: "http://127.0.0.1:9" } } }, new Set());
    check.engineFailed("Claude Code", ["data"], mounts, { PATH: process.env.PATH, ANTHROPIC_API_KEY: FAKE_KEY });
    await check.settled();
    expect(lines).toEqual([`[mcp] Claude Code could not start Seira's own "data" server, but it starts when Seira runs it`]);
  }, 20_000);
});
