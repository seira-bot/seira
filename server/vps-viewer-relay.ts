// Take control for a VPS computer: a loopback port whose connections each reach noVNC through their own relay process.
import { createServer, type AddressInfo, type Socket } from "node:net";
import { killCliTree } from "./procs.ts";
import type { VpsStream, VpsStreamSpawner } from "./vps-command.ts";

export const MAX_VIEWER_RELAYS = 32;
const RELAY_CLOSE_GRACE_MS = 5_000;
const RELAY_KILL_GRACE_MS = 2_000;

export interface ViewerRelayListener {
  port: number;
  readonly open: boolean;
  close(): void;
}

/** A loopback listener that runs one relay process per connection. A relay that fails before its first byte closes it. */
export function listenViewerRelay(
  relayArgs: string[],
  spawnRelay: VpsStreamSpawner,
  onBroken: (detail: string) => void = () => {},
): Promise<ViewerRelayListener> {
  const relays = new Map<VpsStream, Socket>();
  let open = true;
  const stopRelay = (child: VpsStream, socket: Socket) => {
    socket.destroy();
    child.stdin.destroy();
    void killCliTree(child, RELAY_KILL_GRACE_MS);
  };
  const close = () => {
    if (!open) return;
    open = false;
    server.close();
    for (const [child, socket] of relays) stopRelay(child, socket);
    relays.clear();
  };
  const broken = (detail: string) => {
    if (!open) return;
    close();
    onBroken(detail);
  };
  const server = createServer({ noDelay: true, allowHalfOpen: true }, (socket) => {
    socket.on("error", () => {});
    if (!open) { socket.destroy(); return; }
    let child: VpsStream;
    try { child = spawnRelay(relayArgs); }
    catch (error) {
      socket.destroy();
      broken(error instanceof Error ? error.message : String(error));
      return;
    }
    relays.set(child, socket);
    let received = false;
    let finished = false;
    let stderr = "";
    let grace: ReturnType<typeof setTimeout> | undefined;
    const finish = (failure: string | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(grace);
      relays.delete(child);
      socket.end();
      if (failure !== null && !received) broken(failure);
    };
    child.stdin.on("error", () => {});
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { stderr = `${stderr}${chunk}`.slice(-1000); });
    child.stdout.once("data", () => { received = true; });
    socket.pipe(child.stdin);
    child.stdout.pipe(socket);
    socket.once("close", () => {
      if (finished) return;
      child.stdin.end();
      grace = setTimeout(() => { void killCliTree(child, RELAY_KILL_GRACE_MS); }, RELAY_CLOSE_GRACE_MS);
      grace.unref();
    });
    child.once("error", (error) => finish(error.message));
    child.once("close", (code: number | null) => {
      finish(code !== null && code !== 0 ? stderr.trim() || `the relay exited ${code}` : null);
    });
  });
  server.maxConnections = MAX_VIEWER_RELAYS;
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      server.on("error", (error) => broken(error.message));
      // SAFETY: bound to an IPv4 TCP address above, so Node returns AddressInfo, not a socket path.
      const port = (server.address() as AddressInfo).port;
      resolve({ port, get open() { return open; }, close });
    });
  });
}
