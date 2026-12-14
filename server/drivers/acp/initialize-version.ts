import { StringDecoder } from "node:string_decoder";

import { killCliTree, spawnCli } from "../../procs.ts";
import { makeOwnedTempFolder, removeOwnedTempFolder } from "../../temp-folders.ts";

const TIMEOUT_MS = 8_000;
const MAX_BYTES = 1024 * 1024;
const FOLDER_PREFIX = "seira-acp-version-";
const MAX_VERSION_LENGTH = 64;

function usableVersion(value: unknown): string | null {
  return typeof value === "string" && value.length <= MAX_VERSION_LENGTH && /^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(value) ? value : null;
}

/** Reads `agentInfo.version` from the agent's own `initialize` answer, in an empty folder, with no session, tool or
 * permission. Null when the agent does not answer, answers with an error, or names no usable version. */
export async function versionFromInitialize(env: Record<string, string | undefined>, cli: string): Promise<string | null> {
  let cwd: string | undefined;
  let child: ReturnType<typeof spawnCli> | undefined;
  try {
    cwd = makeOwnedTempFolder(FOLDER_PREFIX);
    // Intentional: no `box` request, so the box applies its defaults and passes no `allowEnv`. A turn passes the instance's variable names; this probe stays stricter, and an agent that needs its key to answer `initialize` reports "unavailable", as before.
    child = spawnCli(cli, [], { cwd, env, stdio: ["pipe", "pipe", "pipe"] }, "bot");
    const agent = child;
    return await new Promise<string | null>((resolve) => {
      const decoder = new StringDecoder("utf8");
      let buffer = "";
      let bytes = 0;
      const timer = setTimeout(() => resolve(null), TIMEOUT_MS);
      timer.unref?.();
      const finish = (version: string | null) => { clearTimeout(timer); resolve(version); };
      agent.on("error", () => finish(null));
      agent.on("close", () => finish(null));
      agent.stderr.on("data", () => undefined);
      agent.stdout.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_BYTES) { finish(null); return; }
        buffer += decoder.write(chunk);
        let newline: number;
        while ((newline = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          let message: { id?: unknown; result?: { agentInfo?: { version?: unknown } } | null; error?: unknown };
          try { message = JSON.parse(line); } catch { continue; }
          if (message === null || typeof message !== "object" || message.id !== 1) continue;
          finish(message.error === undefined ? usableVersion(message.result?.agentInfo?.version) : null);
          return;
        }
      });
      agent.stdin.on("error", () => undefined);
      agent.stdin.write(`${JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: 1, clientInfo: { name: "seira-version-probe", version: "1" }, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } },
      })}\n`);
    });
  } catch {
    return null;
  } finally {
    if (child) await killCliTree(child, 500).catch(() => false);
    if (cwd) removeOwnedTempFolder(cwd);
  }
}
