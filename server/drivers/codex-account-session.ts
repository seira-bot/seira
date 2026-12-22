import { isAbsolute } from "node:path";

import { userHome } from "../env-path.ts";
import { killCliTree, spawnCli } from "../procs.ts";
import { CodexRpcError } from "./codex-errors.ts";
import { codexHome } from "./codex-identity.ts";
import { codexLaunch } from "./codex-process.ts";

const MAX_OUTPUT = 1024 * 1024;
const START_TIMEOUT_MS = 10_000;

/** The process ended, was cut off or answered nonsense, so what became of the request is not known. */
export class CodexSessionLost extends Error {}

export interface CodexAccountSession {
  /** Rejects with CodexRpcError when Codex answered with an error, with CodexSessionLost when it did not answer. */
  request(method: string, params: unknown, timeoutMs: number): Promise<unknown>;
}

export type OpenCodexSession = <T>(source: CodexAccountSource, run: (session: CodexAccountSession) => Promise<T>) => Promise<T>;

export interface CodexAccountSource { cli: string; env: Record<string, string | undefined> }

/** One short-lived `codex app-server` with no thread, for calls about the account it is signed in with. Security: its
 * stderr is never kept or logged, and an error names only the method, since either can hold account details. */
export const withCodexAccountSession: OpenCodexSession = async ({ cli, env }, run) => {
  const cwd = userHome(env);
  if (!isAbsolute(cwd) || !codexHome(env)) throw new CodexSessionLost("Codex has no home folder.");
  const child = spawnCli(...codexLaunch(cli, ["app-server"]), { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  const waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  let nextId = 1, buffer = "", received = 0, lost = false;
  const lose = () => {
    lost = true;
    for (const call of waiting.values()) call.reject(new CodexSessionLost("Codex stopped before it answered."));
    waiting.clear();
  };
  const send = (message: unknown) => {
    try { child.stdin.write(`${JSON.stringify(message)}\n`); } catch { lose(); }
  };
  child.stdin.on("error", lose);
  child.stderr.resume();
  child.on("error", lose);
  child.on("close", lose);
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    if (lost) return;
    received += Buffer.byteLength(chunk);
    if (received > MAX_OUTPUT) return lose();
    buffer += chunk;
    for (let newline = buffer.indexOf("\n"); newline !== -1; newline = buffer.indexOf("\n")) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      let message: { id?: unknown; result?: unknown; error?: { code?: unknown } } | null;
      try { message = JSON.parse(line); } catch { return lose(); }
      const call = typeof message?.id === "number" ? waiting.get(message.id) : undefined;
      if (!call || !message) continue;
      waiting.delete(message.id as number);
      if (message.error) call.reject(new CodexRpcError({ code: message.error.code, message: "Codex refused the request." }));
      else call.resolve(message.result);
    }
  });
  const request: CodexAccountSession["request"] = (method, params, timeoutMs) => new Promise((resolve, reject) => {
    if (lost) return reject(new CodexSessionLost("Codex is not running."));
    const id = nextId++;
    const timer = setTimeout(() => { waiting.delete(id); reject(new CodexSessionLost(`Codex did not answer ${method} in time.`)); }, timeoutMs);
    timer.unref?.();
    waiting.set(id, {
      resolve: (value) => { clearTimeout(timer); resolve(value); },
      reject: (error) => { clearTimeout(timer); reject(error); },
    });
    send({ id, method, params });
  });
  try {
    await request("initialize", { clientInfo: { name: "seira", version: "1" } }, START_TIMEOUT_MS);
    send({ method: "initialized", params: {} });
    return await run({ request });
  } finally {
    if (!await killCliTree(child, 1_000)) await killCliTree(child, 0);
  }
};
