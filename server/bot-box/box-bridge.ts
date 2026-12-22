// Runs inside a bot box when the image has no socat, or when the box has a relay: listens on loopback ports and forwards
// each connection to a unix socket bound into the box, dials the relay socket, then runs the engine, carries its output
// and exits with its status.
//   node box-bridge.js --bridge=3128=/run/seira/egress.sock --bridge=8799=/run/seira/harness.sock [--relay=/run/seira/relay.sock] -- claude -p ...
import { spawn } from "node:child_process";
import { connect, createServer, type Server } from "node:net";
import type { Readable, Writable } from "node:stream";

import { dialRelay } from "./relay.ts";

export interface BridgeSpec { port: number; socket: string }

export function parseBridgeArgs(argv: readonly string[]): { bridges: BridgeSpec[]; relay?: string; command: string[] } {
  const bridges: BridgeSpec[] = [];
  let relay: string | undefined;
  let index = 0;
  for (; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--") { index++; break; }
    const relayMatch = /^--relay=(.+)$/.exec(arg);
    if (relayMatch) { relay = relayMatch[1]!; continue; }
    const match = /^--bridge=(\d{1,5})=(.+)$/.exec(arg);
    if (!match) throw new Error(`box-bridge: unexpected argument ${arg}`);
    bridges.push({ port: Number(match[1]), socket: match[2]! });
  }
  return { bridges, ...(relay ? { relay } : {}), command: argv.slice(index) };
}

/** Listens on 127.0.0.1:port and pipes each connection to the socket; resolves once listening. */
export function openBridge(spec: BridgeSpec): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer((client) => {
      const upstream = connect(spec.socket);
      client.on("error", () => upstream.destroy());
      upstream.on("error", () => client.destroy());
      upstream.once("connect", () => { client.pipe(upstream); upstream.pipe(client); });
      client.on("close", () => upstream.destroy());
      upstream.on("close", () => client.destroy());
    });
    server.once("error", reject);
    server.listen(spec.port, "127.0.0.1", () => { server.off("error", reject); resolve(server); });
  });
}

/** How long output that a process left behind by the engine may still hold open is waited for. */
const OUTPUT_GRACE_MS = 1_000;

function carry(from: Readable, to: Writable): void {
  to.on("error", () => from.destroy());
  from.pipe(to, { end: false });
}

export async function runBridged(argv: readonly string[]): Promise<number> {
  const { bridges, relay, command } = parseBridgeArgs(argv);
  if (!command.length) throw new Error("box-bridge: no command after --");
  const servers = await Promise.all(bridges.map(openBridge));
  for (const server of servers) server.unref();
  if (relay) dialRelay(relay);
  // O_NONBLOCK belongs to the open socket, not to one process: any process in the box that shares the box's own stdout can
  // set it, and an engine that expects a blocking stdout then loses a large write to EAGAIN. So the engine gets its own.
  const child = spawn(command[0]!, command.slice(1), { stdio: ["inherit", "pipe", "pipe"] });
  carry(child.stdout, process.stdout);
  carry(child.stderr, process.stderr);
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => { try { child.kill(signal); } catch {} });
  return new Promise((resolve) => {
    child.once("error", () => resolve(127));
    child.once("exit", () => {
      const settle = () => {
        if (process.stdout.writableNeedDrain || process.stderr.writableNeedDrain) return void setTimeout(settle, OUTPUT_GRACE_MS).unref();
        child.stdout.destroy();
        child.stderr.destroy();
      };
      setTimeout(settle, OUTPUT_GRACE_MS).unref();
    });
    child.once("close", (code, signal) => resolve(code ?? (signal ? 128 + 15 : 1)));
  });
}

if (process.argv[1] && /box-bridge\.[jt]s$/.test(process.argv[1])) {
  runBridged(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
