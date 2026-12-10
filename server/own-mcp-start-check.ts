// An engine reports only that one of Seira's own MCP servers failed ("Connection closed" in Claude Code), never why. When
// it does, Seira starts the same launch once itself and writes what happened to the log, which bug reports carry.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { homedir } from "node:os";
import { performance } from "node:perf_hooks";

import { botBox } from "./bot-box/box.ts";
import { isOwnNode, SPAWNED_PROXIES } from "./proxy-paths.ts";
import { redactSecretsInText } from "./redact.ts";

export interface OwnMcpLaunch {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** A server is checked again after this long. */
export const RECHECK_MS = 30 * 60_000;
export const START_CHECK_TIMEOUT_MS = 15_000;
const STDERR_KEPT = 400;
const STDERR_READ = 16_000;
const STOP_GRACE_MS = 2_000;
/** Security: only proxies that run Seira's own code. A gate or the remote proxy starts or reaches a person's server, which
 * must never run outside the engine's session. */
const BUILT_IN_PROXIES: ReadonlySet<string> = new Set([
  SPAWNED_PROXIES.harnessMcp, SPAWNED_PROXIES.agents, SPAWNED_PROXIES.localComputer, SPAWNED_PROXIES.permission,
  SPAWNED_PROXIES.connectors, SPAWNED_PROXIES.phone, SPAWNED_PROXIES.dweb,
]);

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

function tail(text: string, home: string): string {
  const plain = redactSecretsInText(home ? text.split(home).join("~") : text).replace(/\s+/g, " ").trim();
  return plain.length > STDERR_KEPT ? `…${plain.slice(-STDERR_KEPT)}` : plain;
}

/** Node prints the error first and its stack after, so the first line that names an error says the most. */
function stderrSummary(stderr: string, home: string): string {
  const first = stderr.split(/\r?\n/).find((line) => /\b(?:\w*Error|E[A-Z]{3,})\b/.test(line));
  return first ? tail(first, home) : tail(stderr, home);
}

const errorText = (error: unknown) => {
  const failure = error as NodeJS.ErrnoException;
  return failure?.code ? `${failure.code} ${failure.message}` : error instanceof Error ? error.message : String(error);
};

/** Why the launch does not start: null when it answered `initialize`. */
export function startFailure(launch: OwnMcpLaunch, options: { timeoutMs?: number; baseEnv?: NodeJS.ProcessEnv; home?: string } = {}): Promise<string | null> {
  const timeoutMs = options.timeoutMs ?? START_CHECK_TIMEOUT_MS;
  const home = options.home ?? homedir();
  return new Promise((resolve) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(launch.command, launch.args, {
        shell: false,
        windowsHide: true,
        env: { ...(options.baseEnv ?? process.env), ...launch.env },
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      resolve(`could not start: ${tail(errorText(error), home)}`);
      return;
    }
    let stderr = "";
    let stdout = "";
    let decided = false;
    let closed = false;
    const finish = (reason: string | null) => {
      if (decided) return;
      decided = true;
      clearTimeout(timer);
      if (closed || child.pid === undefined) { resolve(reason); return; }
      child.once("close", () => { clearTimeout(force); resolve(reason); });
      child.stdin.end();
      child.kill();
      const force = setTimeout(() => {
        child.kill("SIGKILL");
        setTimeout(() => resolve(`${reason ?? "it answered initialize"}; it did not close after it was stopped`), STOP_GRACE_MS).unref?.();
      }, STOP_GRACE_MS);
      force.unref?.();
    };
    const withStderr = (text: string) => (stderr.trim() ? `${text}; stderr: ${stderrSummary(stderr, home)}` : text);
    const timer = setTimeout(() => finish(withStderr(`no answer to initialize within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
    timer.unref?.();
    child.on("error", (error) => finish(`could not start: ${tail(errorText(error), home)}`));
    child.stdin.on("error", () => {});
    child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < STDERR_READ) stderr += chunk.toString("utf8"); });
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      const lines = stdout.split("\n");
      stdout = lines.pop() ?? "";
      const answer = lines.map(initializeAnswer).find((each) => each !== null);
      if (answer) finish(answer === "ok" ? null : withStderr(`answered initialize with ${tail(answer.error, home)}`));
    });
    child.on("close", (code, signal) => { closed = true; finish(withStderr(`exited ${signal ? `on ${signal}` : `with code ${code}`} before it answered`)); });
    child.stdin.write(INITIALIZE);
  });
}

/** The answer to `initialize`: "ok", the server's error, or null for any other line. */
function initializeAnswer(line: string): "ok" | { error: string } | null {
  let frame: { jsonrpc?: unknown; id?: unknown; result?: { protocolVersion?: unknown }; error?: { message?: unknown } } | null;
  try { frame = JSON.parse(line); } catch { return null; }
  if (!frame || typeof frame !== "object" || frame.jsonrpc !== "2.0" || frame.id !== 1) return null;
  if (frame.error) return { error: typeof frame.error.message === "string" ? frame.error.message : "an error without a message" };
  return frame.result && typeof frame.result === "object" && typeof frame.result.protocolVersion === "string" ? "ok" : { error: "an answer that is not an initialize result" };
}

export function createOwnMcpStartCheck(deps: {
  check?: (launch: OwnMcpLaunch, baseEnv: NodeJS.ProcessEnv) => Promise<string | null>;
  log?: (line: string) => void;
  now?: () => number;
  /** A boxed engine starts its servers inside the box, where this check cannot. */
  boxed?: () => boolean;
} = {}) {
  const check = deps.check ?? ((launch, baseEnv) => startFailure(launch, { baseEnv }));
  const boxed = deps.boxed ?? (() => botBox.scope() !== null);
  const log = deps.log ?? ((line) => console.warn(line));
  const now = deps.now ?? (() => performance.now());
  const lastChecked = new Map<string, number>();
  const running = new Set<Promise<void>>();
  return {
    /** The engine reported these servers failed: each of Seira's own among them is started once, with the environment the
     * engine was launched with, and the outcome logged. `servers` holds only the mounts Seira made, never a bot's own. */
    engineFailed(engine: string, names: readonly string[], servers: Readonly<Record<string, unknown>>, launchEnv: Readonly<Record<string, string | undefined>>): void {
      if (!names.length || boxed()) return;
      const baseEnv = Object.fromEntries(Object.entries(launchEnv).filter((entry): entry is [string, string] => entry[1] !== undefined));
      for (const name of names) {
        const launch = ownMcpLaunch(servers[name]);
        if (!launch) continue;
        const at = lastChecked.get(name);
        if (at !== undefined && now() - at < RECHECK_MS) continue;
        lastChecked.set(name, now());
        const work = check(launch, baseEnv)
          .catch((error: unknown) => `the check failed: ${error instanceof Error ? error.message : String(error)}`)
          .then((reason) => log(reason === null
            ? `[mcp] ${engine} could not start Seira's own "${name}" server, but it starts when Seira runs it`
            : `[mcp] Seira's own "${name}" server does not start (${engine} reported it failed): ${reason}`))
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
