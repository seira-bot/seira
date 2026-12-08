import type { ServerRestartStatus, ServerRestartWait } from "../shared/server-restart.ts";
import { appendAdminAction, type AdminActor } from "./admin-activity.ts";
import { STABLE_RUN_MS } from "./restart.ts";

export function serverRestartStatus(input: {
  offered: boolean;
  startedAt: number;
  now: number;
  restarting: boolean;
  moving: boolean;
  updating: boolean;
}): ServerRestartStatus {
  if (!input.offered) return { offered: false, startedAt: input.startedAt };
  const tooSoon = input.now - input.startedAt < STABLE_RUN_MS;
  const wait: ServerRestartWait | undefined = input.restarting ? "restarting" : input.moving ? "moving" : input.updating ? "updating" : tooSoon ? "too-soon" : undefined;
  return {
    offered: true,
    startedAt: input.startedAt,
    ...(wait ? { wait } : {}),
    ...(wait === "too-soon" ? { retryAt: input.startedAt + STABLE_RUN_MS } : {}),
  };
}

export interface ServerRestarter {
  status(): Promise<ServerRestartStatus>;
  /** One request, made for `actor`: the HTTP status to answer and its body. */
  request(actor: AdminActor): Promise<{ status: number; body: Record<string, unknown> }>;
}

const WAIT_TEXT: Record<Exclude<ServerRestartWait, "too-soon">, string> = {
  moving: "This server is being moved. Try again when the move is done.",
  updating: "This server is updating. Try again when the update is done.",
  restarting: "This server is already restarting.",
};

export function createServerRestarter(options: {
  desktopManaged: boolean;
  managed: boolean;
  launcher: boolean;
  dataDir: string;
  moving(): boolean;
  updating(): Promise<boolean> | boolean;
  restart(): void;
  startedAt?: number;
  now?: () => number;
  delayMs?: number;
}): ServerRestarter {
  const now = options.now ?? Date.now;
  const startedAt = options.startedAt ?? Math.round(performance.timeOrigin);
  const offered = options.launcher && !options.desktopManaged && !options.managed;
  let restarting = false;
  let queue: Promise<unknown> = Promise.resolve();

  async function status(): Promise<ServerRestartStatus> {
    const updating = offered ? await Promise.resolve(options.updating()).catch(() => false) : false;
    return serverRestartStatus({ offered, startedAt, now: now(), restarting, moving: offered && options.moving(), updating });
  }

  async function request(actor: AdminActor): Promise<{ status: number; body: Record<string, unknown> }> {
    const current = await status();
    if (!current.offered) return { status: 409, body: { error: "This server can't be restarted from the app.", code: "unavailable", status: current } };
    if (current.wait === "too-soon") return { status: 429, body: { error: "The server just started. Try again in a minute.", code: "too-soon", status: current } };
    if (current.wait) return { status: 409, body: { error: WAIT_TEXT[current.wait], code: current.wait, status: current } };
    restarting = true;
    appendAdminAction(options.dataDir, { category: "config", action: "restart.server", target: { kind: "server" }, actor });
    setTimeout(options.restart, options.delayMs ?? 300);
    return { status: 202, body: { status: await status() } };
  }

  return {
    status,
    request: (actor) => {
      const next = queue.then(() => request(actor));
      queue = next.catch(() => {});
      return next;
    },
  };
}
