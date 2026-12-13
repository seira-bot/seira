// An engine reports only that one of Seira's own MCP servers failed ("Connection closed" in Claude Code), never why. When
// it does, Seira starts the same launch once itself and writes what happened to the log, which bug reports carry.
// Privacy: the log line holds only codes from closed sets (errno names, Node's load error codes, signal names) and
// integers (an exit code, a JSON-RPC error code), never text the server printed; it is redacted once more as it is written.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { constants } from "node:os";
import { performance } from "node:perf_hooks";

import { botBox } from "./bot-box/box.ts";
import { isOwnNode, SPAWNED_PROXIES } from "./proxy-paths.ts";
import { redactSecretsInText } from "./redact.ts";

export interface OwnMcpLaunch {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** What one start check found: null when the server answered initialize, else fixed codes joined by spaces. */
export type StartOutcome = string | null;

/** A server is checked again after this long. */
export const RECHECK_MS = 30 * 60_000;
export const START_CHECK_TIMEOUT_MS = 15_000;
const STDERR_READ = 16_000;
const STOP_GRACE_MS = 2_000;
/** Security: only proxies that run Seira's own code. A gate or the remote proxy starts or reaches a person's server, which
 * must never run outside the engine's session. */
const BUILT_IN_PROXIES: ReadonlySet<string> = new Set([
  SPAWNED_PROXIES.harnessMcp, SPAWNED_PROXIES.agents, SPAWNED_PROXIES.localComputer, SPAWNED_PROXIES.permission,
  SPAWNED_PROXIES.connectors, SPAWNED_PROXIES.phone, SPAWNED_PROXIES.dweb, SPAWNED_PROXIES.hostFiles,
]);
/** Security: the variables a process needs to start on each platform. Everything a proxy needs from Seira is in its
 * mount's own env; the engine's credentials and settings stay out. */
const START_ENV_KEYS = new Set([
  "PATH", "Path", "PATHEXT", "SystemRoot", "SYSTEMROOT", "windir", "ComSpec", "SystemDrive",
  "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "LANG", "LC_ALL",
]);
const ERRNO_CODES: ReadonlySet<string> = new Set(Object.keys(constants.errno));
const SIGNALS: ReadonlySet<string> = new Set(Object.keys(constants.signals));
/** Node's codes for a script that cannot load. */
const NODE_LOAD_CODES: ReadonlySet<string> = new Set([
  "MODULE_NOT_FOUND", "ERR_MODULE_NOT_FOUND", "ERR_REQUIRE_ESM", "ERR_UNKNOWN_FILE_EXTENSION", "ERR_INVALID_PACKAGE_CONFIG", "ERR_DLOPEN_FAILED",
]);
const CODE_WORD = /\b[A-Z][A-Z0-9_]{1,40}\b/g;
/** MCP's protocol versions are dates. */
const PROTOCOL_VERSION = /^\d{4}-\d{2}-\d{2}$/;

const INITIALIZE = `${JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "seira-start-check", version: "1" } },
})}\n`;

/** One of Seira's own stdio proxies, started with Seira's own executable, as an engine's MCP config holds it. */
export function ownMcpLaunch(server: unknown, execPath: string = process.execPath, env: NodeJS.ProcessEnv = process.env): OwnMcpLaunch | null {
  const mount = server as { command?: unknown; args?: unknown; env?: unknown } | null;
  if (!mount || typeof mount.command !== "string" || !Array.isArray(mount.args) || !mount.args.every((arg) => typeof arg === "string")) return null;
  if (!isOwnNode(mount.command, execPath, env) || !BUILT_IN_PROXIES.has(mount.args[0] as string)) return null;
  const own = mount.env && typeof mount.env === "object" ? Object.entries(mount.env).filter((entry): entry is [string, string] => typeof entry[1] === "string") : [];
  return { command: mount.command, args: [...mount.args] as string[], env: Object.fromEntries(own) };
}

/** The mounts this check may start: the ones Seira made, never a bot's own or its project folder's. */
export function seiraMounts(servers: Readonly<Record<string, unknown>>, botOwned: ReadonlySet<string>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(servers).filter(([name]) => !botOwned.has(name)));
}

/** The part of the engine's launch environment a process needs to start. */
export function startEnvironment(launchEnv: Readonly<Record<string, string | undefined>>): Record<string, string> {
  return Object.fromEntries(Object.entries(launchEnv).filter((entry): entry is [string, string] => START_ENV_KEYS.has(entry[0]) && entry[1] !== undefined));
}

/** Error codes in what the server printed, each a known errno or Node code; nothing else of the text. */
function stderrCodes(stderr: string): string[] {
  const codes = [...stderr.matchAll(CODE_WORD)].map((match) => match[0]).filter((code) => NODE_LOAD_CODES.has(code) || ERRNO_CODES.has(code));
  return [...new Set(codes)].slice(0, 3);
}

const errorCode = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && ERRNO_CODES.has(code) ? code : "unknown";
};

/** Starts the launch, asks it to initialize and stops it again. */
export function startFailure(launch: OwnMcpLaunch, options: { timeoutMs?: number; baseEnv?: Record<string, string> } = {}): Promise<StartOutcome> {
  const timeoutMs = options.timeoutMs ?? START_CHECK_TIMEOUT_MS;
  return new Promise((resolve) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(launch.command, launch.args, {
        shell: false,
        windowsHide: true,
        env: { ...(options.baseEnv ?? startEnvironment(process.env)), ...launch.env },
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      resolve(`spawn-error:${errorCode(error)}`);
      return;
    }
    let stderr = "";
    let stdout = "";
    let decided = false;
    let closed = false;
    const finish = (outcome: StartOutcome) => {
      if (decided) return;
      decided = true;
      clearTimeout(timer);
      if (closed || child.pid === undefined) { resolve(outcome); return; }
      child.once("close", () => { clearTimeout(force); resolve(outcome); });
      child.stdin.end();
      child.kill();
      const force = setTimeout(() => {
        child.kill("SIGKILL");
        setTimeout(() => resolve(`${outcome ?? "started"} not-closed`), STOP_GRACE_MS).unref?.();
      }, STOP_GRACE_MS);
      force.unref?.();
    };
    const withStderr = (outcome: string) => [outcome, ...stderrCodes(stderr).map((code) => `stderr:${code}`)].join(" ");
    const timer = setTimeout(() => finish(withStderr("timeout")), timeoutMs);
    timer.unref?.();
    child.on("error", (error) => finish(`spawn-error:${errorCode(error)}`));
    child.stdin.on("error", () => {});
    child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < STDERR_READ) stderr += chunk.toString("utf8"); });
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      const lines = stdout.split("\n");
      stdout = lines.pop() ?? "";
      const answer = lines.map(initializeAnswer).find((each) => each !== null);
      if (answer !== undefined) finish(answer === "ok" ? null : withStderr(answer));
    });
    child.on("close", (code, signal) => { closed = true; finish(withStderr(signal ? `signal:${SIGNALS.has(signal) ? signal : "unknown"}` : `exit:${Number.isSafeInteger(code) ? code : "unknown"}`)); });
    child.stdin.write(INITIALIZE);
  });
}

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** The answer to `initialize` as MCP defines its result: "ok", a fixed code for any other answer, or null for another line. */
function initializeAnswer(line: string): "ok" | string | null {
  let frame: unknown;
  try { frame = JSON.parse(line); } catch { return null; }
  if (!isRecord(frame) || frame.jsonrpc !== "2.0" || frame.id !== 1) return null;
  if (frame.error !== undefined) {
    const code = isRecord(frame.error) ? frame.error.code : undefined;
    return `init-error:${Number.isSafeInteger(code) ? code : "unknown"}`;
  }
  const result = frame.result;
  const valid = isRecord(result) && typeof result.protocolVersion === "string" && PROTOCOL_VERSION.test(result.protocolVersion)
    && isRecord(result.capabilities) && isRecord(result.serverInfo)
    && typeof result.serverInfo.name === "string" && typeof result.serverInfo.version === "string";
  return valid ? "ok" : "init-invalid";
}

export function createOwnMcpStartCheck(deps: {
  check?: (launch: OwnMcpLaunch, baseEnv: Record<string, string>) => Promise<StartOutcome>;
  /** Where the line is written; the recent log that bug reports carry wraps console. */
  console?: Pick<Console, "warn">;
  now?: () => number;
  /** A boxed engine starts its servers inside the box, where this check cannot. */
  boxed?: () => boolean;
} = {}) {
  const check = deps.check ?? ((launch, baseEnv) => startFailure(launch, { baseEnv }));
  const boxed = deps.boxed ?? (() => botBox.scope() !== null);
  const target = deps.console ?? console;
  const log = (line: string) => target.warn(redactSecretsInText(line));
  const now = deps.now ?? (() => performance.now());
  const lastChecked = new Map<string, number>();
  const running = new Set<Promise<void>>();
  return {
    /** The engine reported these servers failed: each of Seira's own among `servers` is started once, with only the
     * part of the engine's launch environment a process needs to start, and the outcome logged. */
    engineFailed(engine: "Claude Code", names: readonly string[], servers: Readonly<Record<string, unknown>>, launchEnv: Readonly<Record<string, string | undefined>>): void {
      if (!names.length || boxed()) return;
      const baseEnv = startEnvironment(launchEnv);
      for (const name of names) {
        const launch = ownMcpLaunch(servers[name]);
        if (!launch) continue;
        const at = lastChecked.get(name);
        if (at !== undefined && now() - at < RECHECK_MS) continue;
        lastChecked.set(name, now());
        const work = check(launch, baseEnv)
          .catch((): StartOutcome => "check-error")
          .then((outcome) => log(outcome === null
            ? `[mcp] ${engine} could not start Seira's own "${name}" server, but it starts when Seira runs it`
            : `[mcp] Seira's own "${name}" server does not start (${engine} reported it failed): ${outcome}`))
          .finally(() => running.delete(work));
        running.add(work);
      }
    },
    /** Settles once every check started so far has. */
    async settled(): Promise<void> {
      while (running.size) await Promise.all(running);
    },
  };
}

export const ownMcpStartCheck = createOwnMcpStartCheck();
