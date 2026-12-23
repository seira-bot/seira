// Installs and removes the native WhatsApp program: GET shows the state, POST downloads the pinned build, POST file
// takes the bytes of a file, DELETE uninstalls. Security invariants: admin scope for every path, no path, address or
// hash comes from the request, and content types that a page of another origin cannot send without a preflight.
import { setImmediate } from "node:timers/promises";

import type { AdminActionRow } from "../admin-activity.ts";
import { rawBodyRefusal } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { WhatsAppInstallError, WHATSAPP_INSTALL_FAILED, type WhatsAppInstaller, type WhatsAppInstallProblem } from "../whatsapp/install.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface WhatsAppInstallRouteDeps {
  /** The preview gate. Off: every path answers as if it did not exist. */
  enabled(): boolean;
  installer: Pick<WhatsAppInstaller, "state" | "install" | "installFromFile" | "uninstall">;
  record(auth: RequestAuth, row: Omit<AdminActionRow, "at" | "actor">): void;
}

const ROOT = "/api/whatsapp/install";
const STATUS: Record<WhatsAppInstallProblem, number> = { unavailable: 409, busy: 409, cancelled: 409, uninstall: 500, download: 502, check: 422 };

export function createWhatsAppInstallRoutes({ enabled, installer, record }: WhatsAppInstallRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json }) => {
    if (path !== ROOT && path !== `${ROOT}/file`) return PASS;
    const refuse = (status: number, error: string, code: string) => {
      // The rest of an upload is read and dropped, so the client gets this answer and not a broken connection.
      req.resume();
      return void json(res, status, { error, code });
    };
    if (!enabled()) return refuse(404, "Not found.", "not_available");
    if (!auth.scopes.includes("admin")) return refuse(403, "Only an admin can change WhatsApp.", "forbidden");
    const contentType = String(req.headers["content-type"] ?? "").split(";", 1)[0]!.trim().toLowerCase();
    const problem = (error: unknown) => {
      const known = error instanceof WhatsAppInstallError ? error : null;
      return refuse(known ? STATUS[known.problem] : 500, known?.message ?? WHATSAPP_INSTALL_FAILED, known?.problem ?? "check");
    };
    const done = (action: string) => record(auth, { category: "engine", action, target: { kind: "app", name: "WhatsApp" } });
    res.setHeader("cache-control", "no-store");

    if (path === ROOT && method === "GET") return void json(res, 200, installer.state());

    if (path === ROOT && method === "POST") {
      if (contentType !== "application/json") return refuse(415, "content-type must be application/json", "bad_type");
      req.resume();
      // A second request joins the run of the first, which writes the row.
      const joined = installer.state().phase === "installing";
      const install = installer.install().then(() => { if (!joined) done("whatsapp.install"); });
      // A refusal is known at once. The download goes on after this answer, and GET shows how it ends.
      try {
        const answered = await Promise.race([install.then(() => true), setImmediate(false)]);
        return void json(res, answered ? 200 : 202, installer.state());
      } catch (error) {
        return problem(error);
      }
    }

    if (path === `${ROOT}/file` && method === "POST") {
      if (contentType !== "application/octet-stream") return refuse(415, "content-type must be application/octet-stream", "bad_type");
      let ended: ReturnType<typeof rawBodyRefusal> = null;
      // The session may end while a slow client sends the file. The check comes before the file gets its name.
      const bytes = async function* () {
        yield* req.iterator({ destroyOnReturn: false }) as AsyncIterable<Uint8Array>;
        ended = rawBodyRefusal(req);
        if (ended) throw new Error("session_ended");
      };
      try {
        await installer.installFromFile(bytes());
      } catch (error) {
        const refused = ended as ReturnType<typeof rawBodyRefusal>;
        return refused ? refuse(refused.status, refused.error, "session_ended") : problem(error);
      }
      done("whatsapp.install");
      return void json(res, 200, installer.state());
    }

    if (path === ROOT && method === "DELETE") {
      req.resume();
      try {
        await installer.uninstall();
      } catch (error) {
        return problem(error);
      }
      done("whatsapp.uninstall");
      return void json(res, 200, installer.state());
    }
    return refuse(405, "method not allowed", "bad_method");
  };
}
