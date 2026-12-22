import { spawn } from "node:child_process";
import { connect, createServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { openBridge, parseBridgeArgs } from "./box-bridge.ts";
import { bridgedCommand, shellWord } from "./bridge.ts";

const bridges = [{ name: "egress", port: 3128, socket: "/x/egress.sock" }, { name: "harness", port: 8799, socket: "/x/harness.sock" }];

// The box runs only on a Linux Cloud home (detect.ts says "not-linux" anywhere else): the bridge is a POSIX shell
// inside it, over unix sockets at POSIX paths, and Windows has neither.
const linuxBox = describe.skipIf(process.platform === "win32");

linuxBox("the in-box bridge command", () => {
  it("with socat: a shell that starts one socat per bridge, waits for the first, then execs the engine with its argv untouched", () => {
    const { command, args } = bridgedCommand({ socat: "/usr/bin/socat", bridgeScript: "/app/box-bridge.js", node: "/usr/bin/node" }, bridges, "/usr/local/bin/claude", ["-p", "it's", "--x=1"]);
    expect(command).toBe("/bin/sh");
    expect(args[0]).toBe("-c");
    const script = args[1]!;
    expect(script).toContain("'/usr/bin/socat' TCP4-LISTEN:3128,bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:'/run/seira/egress.sock' </dev/null >/dev/null 2>&1 &");
    expect(script).toContain("'/usr/bin/socat' TCP4-LISTEN:8799,bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:'/run/seira/harness.sock' </dev/null >/dev/null 2>&1 &");
    expect(script).toContain("TCP4:127.0.0.1:3128,connect-timeout=0.2");
    expect(script.trimEnd().endsWith('exec "$0" "$@"')).toBe(true);
    expect(args.slice(2)).toEqual(["/usr/local/bin/claude", "-p", "it's", "--x=1"]);
  });

  it("without socat: the bundled Node bridge, then the engine after --", () => {
    const { command, args } = bridgedCommand({ socat: null, bridgeScript: "/app/box-bridge.js", node: "/usr/bin/node" }, bridges, "claude", ["-p"]);
    expect(command).toBe("/usr/bin/node");
    expect(args).toEqual(["/app/box-bridge.js", "--bridge=3128=/run/seira/egress.sock", "--bridge=8799=/run/seira/harness.sock", "--", "claude", "-p"]);
    expect(parseBridgeArgs(args.slice(1))).toEqual({ bridges: [{ port: 3128, socket: "/run/seira/egress.sock" }, { port: 8799, socket: "/run/seira/harness.sock" }], command: ["claude", "-p"] });
  });

  it("with a relay: the Node bridge even where socat is, so each connection the host sends names its own port", () => {
    const { command, args } = bridgedCommand({ socat: "/usr/bin/socat", bridgeScript: "/app/box-bridge.js", node: "/usr/bin/node" }, bridges, "agy", ["--uid="], "/run/seira/relay.sock");
    expect(command).toBe("/usr/bin/node");
    expect(args).toEqual(["/app/box-bridge.js", "--bridge=3128=/run/seira/egress.sock", "--bridge=8799=/run/seira/harness.sock", "--relay=/run/seira/relay.sock", "--", "agy", "--uid="]);
    expect(parseBridgeArgs(args.slice(1))).toEqual({ bridges: [{ port: 3128, socket: "/run/seira/egress.sock" }, { port: 8799, socket: "/run/seira/harness.sock" }], relay: "/run/seira/relay.sock", command: ["agy", "--uid="] });
    expect(bridgedCommand({ socat: null, bridgeScript: "/b.js", node: "/n" }, [], "agy", [], "/run/seira/relay.sock")).toEqual({ command: "/n", args: ["/b.js", "--relay=/run/seira/relay.sock", "--", "agy"] });
  });

  it("no bridges (a shared-network box): the engine as is", () => {
    expect(bridgedCommand({ socat: "/usr/bin/socat", bridgeScript: "/b.js", node: "/n" }, [], "chrome", ["--headless"])).toEqual({ command: "chrome", args: ["--headless"] });
  });

  it("quotes a shell word", () => {
    expect(shellWord("/a b/it's")).toBe(`'/a b/it'\\''s'`);
  });
});

linuxBox("the Node bridge", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  it("pipes a loopback connection to the unix socket and back", async () => {
    const dir = mkdtempSync(join(tmpdir(), "seira-bridge-"));
    dirs.push(dir);
    const socketPath = join(dir, "u.sock");
    const echo = createServer((socket) => socket.on("data", (data) => socket.write(`echo:${data}`)));
    await new Promise<void>((resolve) => echo.listen(socketPath, resolve));
    const bridge = await openBridge({ port: 0, socket: socketPath });
    const port = (bridge.address() as { port: number }).port;
    const answer = await new Promise<string>((resolve, reject) => {
      const client = connect({ host: "127.0.0.1", port }, () => client.write("hi"));
      client.once("data", (data) => { resolve(String(data)); client.destroy(); });
      client.once("error", reject);
    });
    expect(answer).toBe("echo:hi");
    bridge.close();
    echo.close();
  });

  const bridgeScript = fileURLToPath(new URL("./box-bridge.ts", import.meta.url));
  const run = (command: string, args: string[], options: { readAfterMs?: number } = {}) => new Promise<{ code: number | null; bytes: number; stderr: string }>((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let bytes = 0;
    let stderr = "";
    setTimeout(() => child.stdout.on("data", (data: Buffer) => { bytes += data.length; }), options.readAfterMs ?? 0);
    child.stderr.on("data", (data) => { stderr += data; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, bytes, stderr }));
  });

  it("keeps a large engine write whole when another process makes the shared stdout non-blocking", async () => {
    const dir = mkdtempSync(join(tmpdir(), "seira-bridge-"));
    dirs.push(dir);
    const running = join(dir, "running");
    const shared = join(dir, "shared");
    const size = 5_000_000;
    const engine = ["/bin/sh", "-c", `: >${running}; until [ -e ${shared} ]; do sleep 0.05; done; head -c ${size} /dev/zero`];
    // Touching process.stdout sets O_NONBLOCK on the socket that this process and the bridge share. Starting a child
    // clears it again, so the touch waits for the engine.
    const sharer = `
      const { existsSync, writeFileSync } = require("node:fs");
      const child = require("node:child_process").spawn(process.execPath, ${JSON.stringify([bridgeScript, "--", ...engine])}, { stdio: "inherit" });
      const poll = setInterval(() => {
        if (!existsSync(${JSON.stringify(running)})) return;
        clearInterval(poll);
        process.stdout;
        writeFileSync(${JSON.stringify(shared)}, "");
      }, 20);
      child.once("exit", (code) => { process.exitCode = code; });
    `;
    const result = await run(process.execPath, ["-e", sharer], { readAfterMs: 2_000 });
    expect(result.stderr).not.toContain("temporarily unavailable");
    expect(result).toMatchObject({ code: 0, bytes: size });
  });

  it("passes on both outputs and the exit code", async () => {
    const result = await run(process.execPath, [bridgeScript, "--", "/bin/sh", "-c", "echo out; echo err >&2; exit 7"]);
    expect(result).toMatchObject({ code: 7, bytes: 4 });
    expect(result.stderr).toContain("err\n");
  });

  it("ends with the engine when a process it left behind keeps the output open", async () => {
    const started = Date.now();
    expect(await run(process.execPath, [bridgeScript, "--", "/bin/sh", "-c", "sleep 20 & echo out"])).toMatchObject({ code: 0, bytes: 4 });
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it("refuses a malformed argument", () => {
    expect(() => parseBridgeArgs(["--bridge=x"])).toThrow(/unexpected argument/);
  });
});
