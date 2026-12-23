// GET /api/updates/check: whether a newer version exists, and how this install is updated. Read-only, so client sessions may ask.
// GET and POST /api/updates/server: the Update server button, for an admin's session only (server/server-update.ts).
import { existsSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import { z } from "zod";

import { SERVER_REQUEST_ID } from "../../shared/server-restart.ts";
import type { AdminActor } from "../admin-activity.ts";
import { serverVersion } from "../environment.ts";
import type { UpdatesFrom } from "../host/clone-wiring.ts";
import { SERVER_ROOT } from "../proxy-paths.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { ServerLifecycle } from "../server-lifecycle.ts";
import { BACKUP_OFFER, CLEANUP_ID_LIMIT, createServerUpdater, readHostFacts, SERVER_UPDATE_DIR, SERVER_UPDATE_DIR_ENV, SERVICE_UPDATE_DIR, type ServerUpdater } from "../server-update.ts";
import { createUpdateChecker, installKind, updateChannel, type UpdateCheck } from "../update-check.ts";
import { createUpdateHoldNotice } from "../update-hold-notice.ts";
import { PASS, type RouteHandler } from "./table.ts";
import { publicErrorBody } from "../public-error.ts";

export interface UpdateCheckRouteDeps {
  check(): Promise<UpdateCheck>;
  server?: ServerUpdater;
  actor?(auth: RequestAuth, req: IncomingMessage): AdminActor;
}

/** SECURITY: a person's admin session, never loopback: on a server, loopback is a bot's shell or a process beside it. This
 * guards the button only. The request file it leaves is in a folder of the server's user, so until the bots' sandbox is
 * on for self-hosted servers anything running as that user, a bot included, can leave it too.
 * The host must enforce the limits on backup removal independently. */
export function mayUpdateServer(auth: RequestAuth): boolean {
  return auth.kind === "session" && auth.scopes.includes("admin");
}

const updateBody = z.object({
  id: z.string().regex(SERVER_REQUEST_ID).optional(),
  interrupt: z.boolean().optional(),
  resolve: z.boolean().optional(),
  cleanup: z.string().regex(BACKUP_OFFER).optional(),
}).refine((body) => !body.cleanup || (!body.resolve && (body.id?.length ?? 0) <= CLEANUP_ID_LIMIT));

export function createUpdateCheckRoutes(deps: UpdateCheckRouteDeps): RouteHandler {
  return async ({ req, res, path, method, json, auth, readBody }) => {
    if (path === "/api/updates/server" && deps.server && (method === "GET" || method === "POST")) {
      if (!mayUpdateServer(auth)) return json(res, 403, { error: "Only an admin of this server, signed in, can update it.", code: "admin_only" });
      if (method === "GET") return json(res, 200, await deps.server.status());
      const body = updateBody.safeParse(await readBody(req, 1024));
      if (!body.success) return json(res, 400, { error: "Send an update request or { resolve: true }." });
      const done = await deps.server.request(deps.actor?.(auth, req) ?? { kind: "loopback" }, body.data);
      return json(res, done.status, done.body);
    }
    if (path !== "/api/updates/check" || method !== "GET") return PASS;
    try {
      return json(res, 200, await deps.check());
    } catch (error) {
      const failed = publicErrorBody(error, "GET update check", "the update service could not be reached.");
      return json(res, 502, { ...failed, error: `Could not check for updates: ${failed.error}` });
    }
  };
}

export function serverUpdateChecker(where: { desktopManaged: boolean; managed: boolean }): () => Promise<UpdateCheck> {
  return createUpdateChecker({ current: serverVersion(), install: installKind({ ...where, serverRoot: SERVER_ROOT }), channel: updateChannel() });
}

/** Both routes' parts for this server: one shared check, and the button where the install has one. */
export function updateRouteDeps(where: {
  desktopManaged: boolean;
  managed: boolean;
  dataDir: string;
  activeTurns(): number;
  actor(auth: RequestAuth, req: IncomingMessage): AdminActor;
  lifecycle: Pick<ServerLifecycle, "hold" | "exclusive"> & Partial<Pick<ServerLifecycle, "recoveryHold">>;
  /** Tells the admins that an update has held bot turns for a long time. */
  tellHeld(): void;
}): UpdateCheckRouteDeps & { server: ServerUpdater; turnChecked(refused: boolean): void; updates(): UpdatesFrom } {
  const install = installKind({ ...where, serverRoot: SERVER_ROOT });
  const channel = updateChannel();
  const check = createUpdateChecker({ current: serverVersion(), install, channel });
  const dir = process.env[SERVER_UPDATE_DIR_ENV]?.trim() || (install === "docker" ? SERVER_UPDATE_DIR : install === "npm" ? SERVICE_UPDATE_DIR : undefined);
  const server = createServerUpdater({ dir, dataDir: where.dataDir, install, version: serverVersion(), check, activeTurns: where.activeTurns, followsStable: channel === "stable", service: Boolean(process.env.INVOCATION_ID?.trim()), lifecycle: where.lifecycle });
  const turnChecked = createUpdateHoldNotice({ file: join(where.dataDir, "update-hold-notice.json"), holding: server.holding, tell: where.tellHeld });
  return { check, server, actor: where.actor, turnChecked, updates: () => ({ install, runner: readHostFacts(dir).runner, expected: Boolean(process.env.INVOCATION_ID?.trim()) || (dir !== undefined && existsSync(join(dir, "status", "runner"))) }) };
}
