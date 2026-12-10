import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { RECHECK_MS, createOwnMcpStartCheck, ownMcpLaunch, startFailure, type OwnMcpLaunch } from "./own-mcp-start-check.ts";
import { SPAWNED_PROXIES } from "./proxy-paths.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function script(source: string): OwnMcpLaunch {
  const dir = mkdtempSync(join(tmpdir(), "own-mcp-start-"));
  dirs.push(dir);
  const file = join(dir, "server.mjs");
  writeFileSync(file, source);
  return { command: process.execPath, args: [file], env: {} };
}

const ANSWERS = `
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
  const frame = JSON.parse(line);
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: "2025-06-18", serverInfo: { name: "x" } } }) + "\\n");
});
`;

describe("ownMcpLaunch", () => {
  const exec = "C:\\Program Files\\Seira\\Seira.exe";

  it("takes a Seira proxy started with Seira's own executable", () => {
    const mount = { command: exec, args: [SPAWNED_PROXIES.harnessMcp, "browser"], env: { ELECTRON_RUN_AS_NODE: "1", SEIRA_HARNESS_URL: "http://127.0.0.1:1" } };
    expect(ownMcpLaunch(mount, exec, {})).toEqual(mount);
  });

  it("leaves out a person's server, a gate, the remote proxy, an HTTP mount and another program", () => {
    expect(ownMcpLaunch({ command: exec, args: ["C:\\tools\\server.js"], env: {} }, exec, {})).toBeNull();
    expect(ownMcpLaunch({ command: exec, args: [SPAWNED_PROXIES.mcpGate], env: { SEIRA_GATE_UPSTREAM: JSON.stringify({ command: "python", args: ["server.py"] }) } }, exec, {})).toBeNull();
    expect(ownMcpLaunch({ command: exec, args: [SPAWNED_PROXIES.mcpRemote], env: {} }, exec, {})).toBeNull();
    expect(ownMcpLaunch({ type: "http", url: "http://127.0.0.1:1/api/internal/mcp-http/browser" }, exec, {})).toBeNull();
    expect(ownMcpLaunch({ command: "npx", args: [SPAWNED_PROXIES.agents], env: {} }, exec, {})).toBeNull();
  });
});

const PID_FILE = (dir: string) => join(dir, "pid");
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** Answers like the agents proxy: later than the request, and it exits once its input ends. */
const ANSWERS_LATER = `
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync(process.env.PID_FILE, String(process.pid));
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const frame = JSON.parse(line);
  setTimeout(() => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: "2025-06-18" } }) + "\\n"), 200);
});
rl.on("close", () => process.exit(0));
`;

describe("startFailure", () => {
  it("waits for a server that answers later and leaves no process behind", async () => {
    const launch = script("");
    const pidFile = PID_FILE(join(launch.args[0]!, ".."));
    writeFileSync(launch.args[0]!, ANSWERS_LATER);
    expect(await startFailure({ ...launch, env: { PID_FILE: pidFile } })).toBeNull();
    expect(alive(Number(readFileSync(pidFile, "utf8")))).toBe(false);
  });

  it("stops a silent server before it settles", async () => {
    const launch = script("");
    const pidFile = PID_FILE(join(launch.args[0]!, ".."));
    writeFileSync(launch.args[0]!, `import { writeFileSync } from "node:fs"; writeFileSync(process.env.PID_FILE, String(process.pid)); setInterval(() => {}, 1000);`);
    expect(await startFailure({ ...launch, env: { PID_FILE: pidFile } }, { timeoutMs: 1_500 })).toBe("no answer to initialize within 2 s");
    expect(alive(Number(readFileSync(pidFile, "utf8")))).toBe(false);
  });

  it("is null for a server that answers initialize", async () => {
    expect(await startFailure(script(ANSWERS))).toBeNull();
  });

  it("names the exit code and the server's last error words", async () => {
    const reason = await startFailure(script(`process.stderr.write("Error: Cannot find module 'x'\\n"); process.exit(3);`));
    expect(reason).toMatch(/^exited with code 3 before it answered; stderr: Error: Cannot find module 'x'$/);
  });

  it("names a program that cannot be started", async () => {
    const reason = await startFailure({ command: join(tmpdir(), "no-such-seira-program"), args: [], env: {} });
    expect(reason).toMatch(/^could not start: ENOENT /);
  });

  it("treats an error answer or a result that is not initialize's as a failure", async () => {
    const answer = (frame: string) => ({ ...script(`process.stdin.once("data", () => process.stdout.write(process.env.FRAME + "\\n")); setInterval(() => {}, 1000);`), env: { FRAME: frame } });
    expect(await startFailure(answer(`{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"harness unreachable"}}`))).toBe("answered initialize with harness unreachable");
    expect(await startFailure(answer(`{"jsonrpc":"2.0","id":1,"result":{}}`))).toBe("answered initialize with an answer that is not an initialize result");
    const otherId = script(`process.stdin.once("data", () => process.stdout.write('{"jsonrpc":"2.0","id":2,"result":{"protocolVersion":"x"}}\\n', () => process.exit(7)));`);
    expect(await startFailure(otherId)).toBe("exited with code 7 before it answered");
  });

  it("masks a secret in what the server printed", async () => {
    const reason = await startFailure(script(`process.stderr.write("Error: bad key sk-ant-api03-${"a".repeat(40)}\\n"); process.exit(1);`));
    expect(reason).toMatch(/^exited with code 1 before it answered; stderr: Error: bad key /);
    expect(reason).not.toContain("a".repeat(40));
  });

  it("starts the server with the given environment and the mount's own", async () => {
    const reason = await startFailure({ ...script(`process.stderr.write("Error: " + process.env.FROM_LAUNCH + " " + process.env.FROM_MOUNT + " " + (process.env.FROM_SERVER ?? "none") + "\\n"); process.exit(1);`), env: { FROM_MOUNT: "mount" } }, { baseEnv: { FROM_LAUNCH: "launch" } });
    expect(reason).toContain("stderr: Error: launch mount none");
  });

  it("writes the home folder as ~", async () => {
    const reason = await startFailure(script(`process.stderr.write("at /home/someone/app/server.js"); process.exit(1);`), { home: "/home/someone" });
    expect(reason).toContain("stderr: at ~/app/server.js");
  });
});

describe("createOwnMcpStartCheck", () => {
  const exec = process.execPath;
  const servers = {
    agents: { command: exec, args: [SPAWNED_PROXIES.agents], env: {} },
    data: { command: exec, args: [SPAWNED_PROXIES.harnessMcp, "data"], env: {} },
    notes: { command: "npx", args: ["-y", "notes-mcp"], env: {} },
  };

  it("checks each of Seira's own failed servers once and logs why", async () => {
    let clock = 0;
    const lines: string[] = [], checked: string[] = [];
    const check = createOwnMcpStartCheck({
      now: () => clock,
      log: (line) => lines.push(line),
      boxed: () => false,
      check: async (launch, baseEnv) => { expect(baseEnv).toEqual({ PATH: "/bin" }); checked.push(launch.args[0]!); return launch.args[0] === SPAWNED_PROXIES.agents ? "exited with code 1 before it answered" : null; },
    });
    check.engineFailed("Claude Code", ["agents", "data", "notes", "missing"], servers, { PATH: "/bin", UNSET: undefined });
    check.engineFailed("Claude Code", ["agents"], servers, { PATH: "/bin", UNSET: undefined });
    await check.settled();
    expect(checked).toEqual([SPAWNED_PROXIES.agents, SPAWNED_PROXIES.harnessMcp]);
    expect(lines).toEqual([
      `[mcp] Seira's own "agents" server does not start (Claude Code reported it failed): exited with code 1 before it answered`,
      `[mcp] Claude Code could not start Seira's own "data" server, but it starts when Seira runs it`,
    ]);
    clock += RECHECK_MS - 1;
    check.engineFailed("Claude Code", ["agents"], servers, { PATH: "/bin" });
    await check.settled();
    expect(checked).toHaveLength(2);
    clock += 1;
    check.engineFailed("Claude Code", ["agents"], servers, { PATH: "/bin", UNSET: undefined });
    await check.settled();
    expect(checked).toHaveLength(3);
  });

  it("starts nothing while the bot box runs", async () => {
    const checked: string[] = [];
    const check = createOwnMcpStartCheck({ boxed: () => true, log: () => {}, check: async (launch) => { checked.push(launch.command); return null; } });
    check.engineFailed("Claude Code", ["agents"], servers, {});
    await check.settled();
    expect(checked).toEqual([]);
  });
});
