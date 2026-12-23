// A clone's routes. The owner's are behind the sign-in; the new server's own have none: a pairing code or a signed
// message is what lets each of them do anything (clone-move/target.ts).
import type { IncomingMessage, ServerResponse } from "node:http";

import { z } from "zod";

import type { ClonePasskey } from "../../shared/clone.ts";
import type { AdminActionRow } from "../admin-activity.ts";
import { CLONE_TARGET_PATH, type CloneSource } from "../clone-move/source.ts";
import type { CloneTarget } from "../clone-move/target.ts";
import type { IncomingCopy } from "../clone-move/incoming.ts";
import { installationIdentity, operationId } from "../clone-move/messages.ts";
import { json, readBody } from "../harness/http.ts";
import { ADD_WINDOW_MS } from "../passkey-enrollment.ts";
import { PublicError } from "../public-error.ts";
import { requestSource, type RequestAuth } from "../request-auth.ts";
import { isPairedDeviceSession } from "../sessions.ts";
import { signedInAdmin } from "./estate-connection.ts";
import { PASS, type RouteHandler } from "./table.ts";

export const CLONE_PATH = "/api/clone";
const MAX_BODY_BYTES = 8 * 1024;
const NOT_THE_PERSON: Readonly<Record<ClonePasskey, string | null>> = {
  ready: null,
  "sign-in": "Sign in with your passkey again, then do this within 15 minutes.",
  new: "Your passkey is new. For your safety, it can do this from 24 hours after you added it.",
};
const NOT_SAVED = "This server couldn't save how far the clone is. Look for a full disk, then look at the clone again before you go on.";

/** The person's own sentence for each failure: one that nobody wrote is a record that didn't reach the disk. */
async function answered(res: ServerResponse, work: () => Promise<unknown>): Promise<void> {
  res.setHeader("cache-control", "no-store");
  try {
    json(res, 200, await work());
  } catch (error) {
    if (error instanceof PublicError) return json(res, error.status, { error: error.message });
    console.warn(`clone move: ${error instanceof Error ? error.message : String(error)}`);
    json(res, 507, { error: NOT_SAVED });
  }
}
async function bodyOf<T>(req: IncomingMessage, shape: z.ZodType<T>): Promise<T> {
  const body = shape.safeParse(await readBody(req, MAX_BODY_BYTES));
  if (!body.success) throw new PublicError("That request can't be read.", 400);
  return body.data;
}

const grant = z.string().max(200), message = z.unknown();
const openBody = z.object({ code: z.string().min(1).max(200) });
const stageBody = z.object({ grant, operation: operationId, source: installationIdentity });
const cancelBody = z.object({ operation: operationId, cancel: message });
const commitBody = z.object({ operation: operationId, confirmation: message });
const revokeBody = z.object({ operation: operationId, request: message });
const offerBody = z.object({ operation: operationId, offer: message });
const operationBody = z.object({ operation: operationId });

/** The new server's routes, before the sign-in. True when the request was one of them. */
export function createCloneTargetRoutes(target: CloneTarget | null, copy: IncomingCopy | null) {
  return async (req: IncomingMessage, res: ServerResponse, path: string, method: string, query: URLSearchParams): Promise<boolean> => {
    if (!target || !copy || !path.startsWith(CLONE_TARGET_PATH)) return false;
    const step = path.slice(CLONE_TARGET_PATH.length);
    await answered(res, async () => {
      if (method !== "POST") throw new PublicError("Send a POST request.", 405);
      // No page can send these types to another origin without asking first.
      if (step === "part") {
        if (req.headers["content-type"] !== "application/octet-stream") throw new PublicError("Send the part as a file.", 415);
        return copy.part(query.get("operation") ?? "", /^Bearer ([\w-]{1,200})$/u.exec(req.headers.authorization ?? "")?.[1] ?? "", Number(query.get("offset") ?? NaN), req);
      }
      if (!/^application\/json\b/iu.test(String(req.headers["content-type"] ?? ""))) throw new PublicError("Send the request as JSON.", 415);
      switch (step) {
        case "open": return target.open((await bodyOf(req, openBody)).code, requestSource(req));
        case "stage": { const body = await bodyOf(req, stageBody); return { staged: await target.stage(body.grant, body.operation, body.source) }; }
        case "cancel": { const body = await bodyOf(req, cancelBody); return target.cancel(body.operation, body.cancel); }
        case "offer": { const body = await bodyOf(req, offerBody); return copy.offer(body.operation, body.offer); }
        case "install": { const body = await bodyOf(req, offerBody); return copy.install(body.operation, body.offer); }
        case "commit": { const body = await bodyOf(req, commitBody); target.commit(body.operation, body.confirmation); return target.status(body.operation); }
        case "revoke": { const body = await bodyOf(req, revokeBody); return { stopped: await target.revoke(body.operation, body.request) }; }
        case "status": return target.status((await bodyOf(req, operationBody)).operation);
        default: throw new PublicError("Not found.", 404);
      }
    });
    return true;
  };
}

export interface CloneRouteDeps {
  /** Null where the server is not a self-hosted one. */
  source: CloneSource | null;
  /** When this passkey was added here, or null when it is gone. */
  passkeyAddedAt(passkeyId: string): number | null;
  /** The session is live and has the admin scope now. */
  adminSession(sessionId: string): boolean;
  audit(auth: RequestAuth, req: IncomingMessage, row: Omit<AdminActionRow, "at" | "actor">): void;
  now?: () => number;
}

const confirmBody = operationBody.extend({ leaveOut: z.boolean().default(false) });
const reserveBody = z.object({ address: z.string().min(1).max(300), code: z.string().min(1).max(200) });

/** How long a passkey has been here before it may stop this server: time for its owner to see one that isn't theirs. */
export const SETTLED_PASSKEY_MS = 24 * 60 * 60_000;

export function createCloneRoutes({ source, passkeyAddedAt, adminSession, audit, now = Date.now }: CloneRouteDeps): RouteHandler {
  /** Security: a script's token, a phone, a move's sign-in and a caller on this computer are none of them the owner at a
   * browser. A bot that this server trusts as its owner can still make itself a sign-in and reserve, which stops nothing. */
  const owner = (auth: RequestAuth): auth is Extract<RequestAuth, { kind: "session" }> =>
    signedInAdmin(auth) && !auth.session.moveOut && !auth.session.moveIn && !isPairedDeviceSession(auth.session) && adminSession(auth.session.id);
  /** Security: what stops this server, or starts it again, needs the person themselves. This server knows no password, and
   * whoever reads a code sent by email, as a bot can, may add a passkey with it: one added just now proves no more. */
  const passkeyOf = ({ session }: Extract<RequestAuth, { kind: "session" }>): ClonePasskey => {
    if (session.passkeyId === undefined || now() - session.createdAt >= ADD_WINDOW_MS) return "sign-in";
    const added = passkeyAddedAt(session.passkeyId);
    return added !== null && now() - added >= SETTLED_PASSKEY_MS ? "ready" : "new";
  };

  return async ({ req, res, path, method, auth }) => {
    const step = path === CLONE_PATH ? "" : path.startsWith(`${CLONE_PATH}/`) ? path.slice(CLONE_PATH.length + 1) : null;
    if (step === null || !source || !(step === "" ? method === "GET" : method === "POST" && ["reserve", "confirm", "undo"].includes(step))) return PASS;
    return answered(res, async () => {
      const check = () => {
        if (!owner(auth)) throw new PublicError("Only an admin who is signed in to this server in a browser can clone it.", 403);
        const passkey = passkeyOf(auth), refusal = NOT_THE_PERSON[passkey];
        if (step === "confirm" && refusal) throw new PublicError(refusal, 403);
        return { passkey, refusal };
      };
      const { passkey } = check();
      if (step === "") return { clone: await source.view(), passkey };
      const did = (operation: string, changed?: string[]) => audit(auth, req, { category: "config", action: `clone.${step}`, target: { kind: "server", id: operation }, ...(changed ? { changed } : {}) });
      if (step === "reserve") {
        const { address, code } = await bodyOf(req, reserveBody);
        check();
        const clone = await source.reserve(address, code);
        did(clone.operation);
        return { clone };
      }
      if (step === "confirm") {
        const { operation, leaveOut } = await bodyOf(req, confirmBody);
        check();
        const clone = await source.confirm(operation, leaveOut);
        did(operation, leaveOut ? ["leaveOut"] : undefined);
        return { clone };
      }
      const { operation } = await bodyOf(req, operationBody);
      const clone = await source.undo(operation, check().refusal);
      did(operation);
      return { clone };
    });
  };
}
