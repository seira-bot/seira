// The file tools of a chat bot on a server with no desktop app, as an MCP server over stdio JSON-RPC 2.0.
// Env, set by the harness: SEIRA_HOST_FILE_ROOTS, a JSON list of { path, write }. Every call is held to those folders.
import { homedir } from "node:os";
import readline from "node:readline";

import { hostFileRefusal } from "./host-file-gate.ts";
import { HOST_FILE_TOOLS, hostFileRelay } from "./host-file-tools.ts";
import { parseHostFileRoots } from "./host-files-roots.ts";

type Json = Record<string, unknown>;

const roots = parseHostFileRoots(process.env.SEIRA_HOST_FILE_ROOTS);
if (!roots) {
  process.stderr.write("invalid host file roots\n");
  process.exit(2);
}

const home = homedir();
const relay = hostFileRelay(home);
const send = (message: Json) => process.stdout.write(`${JSON.stringify(message)}\n`);
const result = (id: unknown, value: unknown) => send({ jsonrpc: "2.0", id, result: value });
const failure = (id: unknown, code: number, message: string) => send({ jsonrpc: "2.0", id, error: { code, message } });
const refused = (id: unknown, text: string) => result(id, { content: [{ type: "text", text }], isError: true });

/** Only these folders are open: a path outside them is refused whatever the bot's folder setting says. */
async function refusalFor(tool: string, args: Json): Promise<string | null> {
  const query = new URLSearchParams({ tool });
  if (typeof args.path === "string") query.set("path", args.path);
  else if (args.path !== undefined) query.set("pathInvalid", "1");
  return hostFileRefusal({
    folders: { limited: true, grants: roots! },
    ownRoots: [],
    query,
    home,
  });
}

async function handle(message: Json): Promise<void> {
  const { id, method } = message as { id?: unknown; method?: unknown };
  if (typeof method !== "string") return;
  const params = (message.params ?? {}) as Json;
  switch (method) {
    case "initialize":
      result(id, {
        protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "host-files", version: "0.1.0" },
      });
      return;
    case "notifications/initialized":
    case "notifications/cancelled":
      return;
    case "ping":
      result(id, {});
      return;
    case "tools/list":
      result(id, { tools: HOST_FILE_TOOLS });
      return;
    case "tools/call": {
      const name = params.name;
      if (typeof name !== "string" || !HOST_FILE_TOOLS.some((tool) => tool.name === name)) {
        failure(id, -32602, `Unknown tool: ${String(name)}`);
        return;
      }
      const args = typeof params.arguments === "object" && params.arguments !== null && !Array.isArray(params.arguments) ? params.arguments as Json : {};
      const refusal = await refusalFor(name, args);
      if (refusal) {
        refused(id, refusal);
        return;
      }
      result(id, await relay({ name, arguments: args }));
      return;
    }
    default:
      if (id !== undefined) failure(id, -32601, `Method not found: ${method}`);
  }
}

const lines = readline.createInterface({ input: process.stdin, terminal: false });
lines.on("line", (line) => {
  const text = line.trim();
  if (!text) return;
  let message: Json;
  try {
    message = JSON.parse(text) as Json;
  } catch {
    return;
  }
  void handle(message).catch((error: unknown) => {
    if (message.id !== undefined) failure(message.id, -32603, error instanceof Error ? error.message : String(error));
  });
});
lines.on("close", () => process.exit(0));
