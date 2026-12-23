// The owner hand-off of a self-hosted server: a dashboard that holds this server's own key asks, with a signed request,
// for one browser sign-in for the owner (docs/self-hosting.md, "Open this server from a dashboard"). The request is the
// one a Cloud home answers (cloud-home.ts), but nothing here turns on Cloud home mode.
import { constants, closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";

import type { OwnerHandoffBlock, OwnerHandoffStatus } from "../shared/owner-handoff.ts";
import { removeDeadTempFiles, writeFileDurably } from "./atomic.ts";
import {
  CLOUD_BROWSER_SIGN_IN_MAX_TTL_S, CLOUD_PAIRING_PATH, OWNER_EMAIL, cloudSignedKeyFingerprint, createCloudRequestVerifier, createCloudSignedClockStore, signInWindowFields,
  type CloudSignedClockOptions,
} from "./cloud-home.ts";
import { isLoopbackHost } from "./request-auth.ts";
import type { SessionRegistry } from "./sessions.ts";

/** The key and the owner record together, so one is never read with the other's replacement. In no backup. */
export const OWNER_HANDOFF_KEY_FILE = "owner-handoff-key.json";
/** The owner's choices and what is known about the key. In no backup. */
export const OWNER_HANDOFF_FILE = "owner-handoff.json";

const FAILURES = 10;
const FAILURE_WINDOW_MS = 60_000;
const MAX_SOURCES = 1_000;
const EXPOSURE_CHECK_MS = 30_000;
const MAX_FILE_BYTES = 4096;
/** Fits the choice file. With more keys than this the oldest is forgotten. */
const MAX_EXPOSED = 50;

const httpsAddress = z.string().max(300).refine((value) => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === value && !isLoopbackHost(url.host);
  } catch { return false; }
});
const keyText = z.string().regex(/^[A-Za-z0-9_-]{43,128}$/);
const keySchema = z.strictObject({
  version: z.literal(1),
  key: keyText,
  owner: z.strictObject({ id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{2,127}$/), email: z.string().max(254).regex(OWNER_EMAIL) }),
  address: httpsAddress,
});
export type OwnerHandoffKey = z.infer<typeof keySchema>;

const fingerprint = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
/** `off` outlives a new key. `accepted` and `exposed` name keys, so a new key starts without them. `unreadKeyExposed`: a
 * key file that Seira could not read was there beside a bot outside a box, so the next key it can read counts as that one. */
const choiceSchema = z.strictObject({ version: z.literal(1), off: z.literal(true).optional(), accepted: fingerprint.optional(), exposed: z.array(fingerprint).max(MAX_EXPOSED).optional(), unreadKeyExposed: z.literal(true).optional() });
type Choice = z.infer<typeof choiceSchema>;

/** `unproven`: the box is on and its self-check has not run yet. */
export type EveryBotBoxed = "yes" | "no" | "unproven";

export function everyBotBoxed(box: { enabled(): boolean; report(): { checks: { passed: number; total: number; failed: readonly string[] } | null } }): EveryBotBoxed {
  if (!box.enabled()) return "no";
  const { checks } = box.report();
  if (!checks) return "unproven";
  return checks.total > 0 && checks.passed === checks.total && checks.failed.length === 0 ? "yes" : "no";
}

type SmallFile = { state: "absent" } | { state: "unusable"; why: string; text?: string } | { state: "read"; text: string };

/** Never follows a link and never waits on a pipe. */
function readPrivateFile(path: string): SmallFile {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? { state: "absent" } : { state: "unusable", why: "it cannot be read" }; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return { state: "unusable", why: "it is not a small file" };
    if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) return { state: "unusable", why: "others can read it; make it owner-only (0600)", text: readFileSync(fd, "utf8") };
    return { state: "read", text: readFileSync(fd, "utf8") };
  } catch { return { state: "unusable", why: "it cannot be read" }; }
  finally { closeSync(fd); }
}

function parsed<T>(schema: z.ZodType<T>, text: string): T | null {
  try { return schema.parse(JSON.parse(text)); } catch { return null; }
}

/** The fingerprint of the key in a file that Seira may not accept, or null when no key can be told from it. */
function anyKeyPrint(text: string | undefined): string | null {
  const held = text === undefined ? null : parsed(z.looseObject({ key: keyText }), text);
  return held && cloudSignedKeyFingerprint(held.key);
}

/** Counts failed requests by source. It is asked only after a signature has failed, so it never refuses a valid one. */
function createFailureLimit(now: () => number) {
  const sources = new Map<string, { count: number; until: number }>();
  return (source: string): { limited: boolean; retryAfterSeconds: number } => {
    const at = now();
    let entry = sources.get(source);
    if (!entry || entry.until <= at) {
      entry = { count: 0, until: at + FAILURE_WINDOW_MS };
      sources.delete(source);
      if (sources.size >= MAX_SOURCES) sources.delete(sources.keys().next().value!);
      sources.set(source, entry);
    }
    entry.count += 1;
    return { limited: entry.count > FAILURES, retryAfterSeconds: Math.ceil((entry.until - at) / 1000) };
  };
}

export interface SignedHandoffRequest { timestamp: string | undefined; nonce: string | undefined; signature: string | undefined; body: Buffer; source: string; /** How the request arrived: scheme and host. */ origin: string | null }
export interface SignedHandoffAnswer { status: 200 | 400 | 401 | 403 | 429 | 503; body: Record<string, unknown> }

interface HandoffFilesDeps { dataDir: string; boxed(): EveryBotBoxed; log?: (line: string) => void }

function handoffFiles({ dataDir, boxed, log = () => {} }: HandoffFilesDeps) {
  const keyFile = join(dataDir, OWNER_HANDOFF_KEY_FILE), choiceFile = join(dataDir, OWNER_HANDOFF_FILE);
  let warned = "";
  removeDeadTempFiles(dataDir, [basename(keyFile), basename(choiceFile)]);
  const warn = (line: string) => {
    if (warned !== line) log(line);
    warned = line;
  };

  /** Security: a choice file that cannot be understood may have named this key as exposed, so it counts as off and exposed. */
  const readChoice = (print: string | null): Choice => {
    const file = readPrivateFile(choiceFile);
    if (file.state === "absent") return { version: 1 };
    return (file.state === "read" ? parsed(choiceSchema, file.text) : null) ?? { version: 1, off: true, ...(print ? { exposed: [print] } : { unreadKeyExposed: true as const }) };
  };

  const save = (choice: Choice) => writeFileDurably(choiceFile, `${JSON.stringify(choice)}\n`, { mode: 0o600 });

  /** Security: a bot outside a box can have copied the key, so the key stays marked after every bot is in a box again. A key
   * in a file that Seira refuses to use is marked too: the file may be put right later. */
  const noteExposure = (print: string | null): Choice => {
    const choice = readChoice(print), { exposed = [], unreadKeyExposed, ...rest } = choice;
    const outside = boxed() === "no";
    let next = choice;
    if (print === null) {
      if (outside && !unreadKeyExposed) next = { ...choice, unreadKeyExposed: true };
    } else if ((outside || unreadKeyExposed) && !(exposed.includes(print) && !unreadKeyExposed)) {
      next = { ...rest, exposed: [...exposed.filter((known) => known !== print), print].slice(-MAX_EXPOSED) };
    }
    if (next !== choice) try { save(next); } catch { warn(`owner hand-off: ${OWNER_HANDOFF_FILE} cannot be written`); }
    return next;
  };

  return {
    save,
    /** The key that may be used, with what is known about it. It marks an exposed key on the way. */
    read(): { record: OwnerHandoffKey; print: string; choice: Choice } | null {
      const file = readPrivateFile(keyFile);
      if (file.state === "absent") return null;
      const record = file.state === "read" ? parsed(keySchema, file.text) : null;
      const print = record ? cloudSignedKeyFingerprint(record.key) : anyKeyPrint(file.text);
      const choice = noteExposure(print);
      if (record && print) return { record, print, choice };
      warn(`owner hand-off: ${OWNER_HANDOFF_KEY_FILE} is ignored: ${file.state === "unusable" ? file.why : "it is not a hand-off key"}`);
      return null;
    },
  };
}

/** A key can arrive while a bot outside a box is at work, with no request to notice it. */
function watchExposure(look: () => unknown): () => void {
  look();
  const timer = setInterval(look, EXPOSURE_CHECK_MS);
  timer.unref();
  return () => clearInterval(timer);
}

export type OwnerHandoffDeps = HandoffFilesDeps & { sessions: Pick<SessionRegistry, "openPairing" | "cancelPairing"> } & Omit<CloudSignedClockOptions, "clockStore">;

export function createOwnerHandoff(deps: OwnerHandoffDeps) {
  const files = handoffFiles(deps);
  const log = deps.log ?? (() => {});
  const failed = createFailureLimit(deps.monoNow ?? (() => performance.now()));
  let verifier: { print: string; verify: ReturnType<typeof createCloudRequestVerifier>["verify"] } | null = null;
  let windows: Array<{ id: string; expiresAt: number }> = [];

  const closeWindows = () => {
    for (const { id } of windows) deps.sessions.cancelPairing(id);
    windows = [];
  };

  /** Made when the key is first seen, not at the first request: a new clock record refuses requests for its first seconds. */
  const verifierFor = (print: string, key: string) => {
    if (verifier?.print !== print) {
      const clock = { now: deps.now, monoNow: deps.monoNow, startedAt: deps.startedAt, startedMono: deps.startedMono };
      const clockStore = createCloudSignedClockStore({ ...clock, dir: deps.dataDir, keyFingerprint: print });
      verifier = { print, verify: createCloudRequestVerifier({ secret: key, ...clock, clockStore }).verify };
      closeWindows();
    }
    return verifier.verify;
  };

  const current = () => {
    const held = files.read();
    if (!held) { closeWindows(); return null; }
    const verify = verifierFor(held.print, held.record.key);
    const { choice } = held, boxed = deps.boxed();
    let blocked: OwnerHandoffBlock | null = null;
    if (choice.off) blocked = "off";
    else if (boxed === "unproven") blocked = "box_not_checked";
    else if (boxed === "yes") blocked = choice.exposed?.includes(held.print) ? "new_key_needed" : null;
    else if (choice.accepted !== held.print) blocked = "bots_outside_box";
    return { ...held, verify, boxed, blocked };
  };

  const status = (): OwnerHandoffStatus => {
    const now = current();
    if (!now) return { key: false };
    return { key: true, owner: now.record.owner.email, address: now.record.address, ready: now.blocked === null, ...(now.blocked ? { blocked: now.blocked } : {}), everyBotBoxed: now.boxed === "yes" };
  };

  const stop = watchExposure(current);

  return {
    status,
    ownerEmail: (): string | null => files.read()?.record.owner.email ?? null,
    /** Null when this server has no key: the route is then not there. */
    signed(input: SignedHandoffRequest): SignedHandoffAnswer | null {
      const now = current();
      if (!now) return null;
      const verdict = now.verify({ ...input, method: "POST", target: CLOUD_PAIRING_PATH });
      if (!verdict.ok) {
        const limit = verdict.error === "busy" ? null : failed(input.source);
        if (limit?.limited) return { status: 429, body: { error: "rate_limited", retryAfterSeconds: limit.retryAfterSeconds } };
        log(`owner hand-off refused from ${input.source}: ${verdict.error}`);
        return { status: verdict.status, body: { error: verdict.error } };
      }
      const refuse = (status: 400 | 403, error: string): SignedHandoffAnswer => {
        log(`owner hand-off refused from ${input.source}: ${error}`);
        return { status, body: { error } };
      };
      if (input.origin !== now.record.address) return refuse(403, "wrong_address");
      let body: unknown;
      try { body = JSON.parse(input.body.toString("utf8")); } catch { return refuse(400, "invalid_body"); }
      if (!body || typeof body !== "object" || Array.isArray(body)) return refuse(400, "invalid_body");
      const { purpose, ownerId, owner, team, member, ...rest } = body as Record<string, unknown>;
      if (purpose !== "browser") return refuse(400, "invalid_purpose");
      if (team !== undefined || member !== undefined) return refuse(400, "not_a_team");
      // The page shows the stored email; a request that brings one is refused, so nobody expects it to count.
      if (owner !== undefined) return refuse(400, "invalid_owner");
      if (ownerId !== now.record.owner.id) return refuse(403, "wrong_owner");
      const fields = signInWindowFields(rest);
      if (!fields.ok) return refuse(400, fields.error);
      if (now.blocked) return refuse(403, now.blocked);
      const opened = deps.sessions.openPairing({
        scopes: ["admin", "client"], label: fields.label ?? "Dashboard", browser: true, owner: now.record.owner.email, device: "computer",
        ttlMs: Math.min(fields.ttlSeconds ?? CLOUD_BROWSER_SIGN_IN_MAX_TTL_S, CLOUD_BROWSER_SIGN_IN_MAX_TTL_S) * 1000,
      });
      const wall = (deps.now ?? Date.now)();
      windows = [...windows.filter((window) => window.expiresAt > wall), { id: opened.id, expiresAt: opened.expiresAt }];
      return { status: 200, body: { credential: opened.credential, expiresAt: opened.expiresAt, purpose: "browser" } };
    },
    /** `acceptBotsOutsideBox`: the owner's word that a bot outside a box may read the key. */
    turnOn({ acceptBotsOutsideBox }: { acceptBotsOutsideBox: boolean }): OwnerHandoffStatus {
      const now = current();
      if (!now) return { key: false };
      const { exposed, accepted } = now.choice;
      const next = acceptBotsOutsideBox && now.boxed === "no" ? now.print : accepted;
      files.save({ version: 1, ...(next ? { accepted: next } : {}), ...(exposed ? { exposed } : {}) });
      return status();
    },
    turnOff(): OwnerHandoffStatus {
      const now = current();
      if (!now) return { key: false };
      const { exposed } = now.choice;
      closeWindows();
      files.save({ version: 1, off: true, ...(exposed ? { exposed } : {}) });
      return status();
    },
    stop,
  };
}

export type OwnerHandoff = ReturnType<typeof createOwnerHandoff>;

/** Only a self-hosted server answers. The desktop app can use the same data folder with bots outside a box, so there the
 * key is only marked. */
export function startOwnerHandoff(place: "self-hosted" | "desktop" | "managed", deps: OwnerHandoffDeps): OwnerHandoff | null {
  if (place === "self-hosted") return createOwnerHandoff(deps);
  if (place === "desktop") watchExposure(handoffFiles(deps).read);
  return null;
}
