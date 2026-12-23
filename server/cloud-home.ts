// Seira Cloud Pro home machine. The server binds 127.0.0.1 behind an edge proxy and every request carries X-Forwarded-*
// headers, so no network request is ever the loopback owner. The Admin never holds a session: it signs a request with the
// bootstrap secret (HMAC-SHA256 over method, path and query, timestamp, nonce and body hash). A valid pairing request opens
// one ordinary pairing window; a valid health request reads the content-free health report (server/cloud-health.ts).
// Nothing on a Cloud home is routed to a platform model gateway, except a free trial's Claude credit.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, statSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import type { Surface } from "../shared/wire.ts";
import { writeFileAtomic } from "./atomic.ts";
import { hostedWorkspaceConfigured } from "./enterprise.ts";
import { parseMemberClaim, teamMemberEmail, teamRoleScopes, type CloudTeam } from "./cloud-team.ts";
import { isLoopbackHost } from "./request-auth.ts";
import { formatPairingCode, type SessionRegistry } from "./sessions.ts";
import { PublicError } from "./public-error.ts";

/** Any of these switches the server into Cloud home mode; then all are required. */
export const CLOUD_HOME_KEYS = ["SEIRA_CLOUD_ROLE", "SEIRA_CLOUD_MACHINE_ID", "SEIRA_CLOUD_ADMIN_URL", "SEIRA_CLOUD_BOOTSTRAP_SECRET"] as const;
/** A platform model gateway's settings: a Cloud home logs one warning, and neither it nor anything it starts sees them. */
export const CLOUD_IGNORED_KEYS = ["SEIRA_HOSTED_MODEL_URL", "SEIRA_HOSTED_MODEL_TOKEN", "SEIRA_HOSTED_MODELS"] as const;
export const CLOUD_PAIRING_PATH = "/api/cloud/pairing";
export const CLOUD_HEALTH_PATH = "/api/cloud/health";
export const CLOUD_PAIRING_DEFAULT_TTL_S = 300;
export const CLOUD_PAIRING_MAX_TTL_S = 600;
/** A browser sign-in's owner: printable ASCII with no space, `<` or `>`, and exactly one `@`. */
export const OWNER_EMAIL = /^[!-;=?A-~]{1,64}@[!-;=?A-~]{1,189}$/;
/** A browser sign-in is redeemed the moment its tab loads. */
export const CLOUD_BROWSER_SIGN_IN_MAX_TTL_S = 120;
/** How far a signed request's timestamp may be from this machine's clock. */
export const CLOUD_PAIRING_SKEW_S = 300;
export const CLOUD_SIGNED_FUTURE_S = 30;
const SIGNED_STARTED_AT = Date.now();
const SIGNED_STARTED_MONO = performance.now();
/** How long a used nonce is refused. Longer than the whole accepted window. */
export const CLOUD_PAIRING_NONCE_MS = 10 * 60_000;
const MAX_NONCES = 10_000;
export const CLOUD_HOME_MARKER = ".seira-cloud-home.json";

export type CloudHomeRole = "home" | "team";

export interface CloudHomeConfig {
  /** `home`: one person's My Cloud. `team`: a Team Cloud several people use (docs/team-cloud.md). */
  role: CloudHomeRole;
  /** The team this machine is the home of; null on a My Cloud. */
  team: CloudTeam | null;
  machineId: string;
  adminOrigin: string;
  publicOrigin: string;
  /** The addresses this home answered at before a move to another provider (SEIRA_CLOUD_LEGACY_ORIGINS), each an exact https
   * origin. The old address forwards here with Host rewritten to `publicOrigin`'s name, so a page or client still on it
   * sends that address as its Origin, which counts as this home's own. Empty for a home that never moved. */
  legacyOrigins: string[];
  bootstrapSecret: string;
  warnings: string[];
}

export function cloudHomeConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return CLOUD_HOME_KEYS.some((key) => env[key] !== undefined);
}

function invalid(why: string): never {
  throw new Error(`Cloud home configuration is invalid: ${why}.`);
}

function exactHttpsOrigin(raw: string | undefined, name: string): string {
  let url: URL;
  try {
    if (!raw || raw !== raw.trim()) throw new Error();
    url = new URL(raw);
  } catch { return invalid(`${name} must be an https origin`); }
  if (url.protocol !== "https:" || url.username || url.password || (raw !== url.origin && raw !== `${url.origin}/`)) {
    invalid(`${name} must be an exact https origin with no path`);
  }
  return url.origin;
}

export const MAX_LEGACY_ORIGINS = 8;

/** SEIRA_CLOUD_LEGACY_ORIGINS, comma-separated: exact https origins only, never a loopback name (a loopback Origin means this
 * machine), at most MAX_LEGACY_ORIGINS; this home's own address among them is dropped. */
function legacyOrigins(raw: string | undefined, publicOrigin: string): string[] {
  const entries = (raw ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
  if (entries.length > MAX_LEGACY_ORIGINS) invalid(`SEIRA_CLOUD_LEGACY_ORIGINS names more than ${MAX_LEGACY_ORIGINS} origins`);
  const origins = entries.map((entry) => exactHttpsOrigin(entry, "every SEIRA_CLOUD_LEGACY_ORIGINS entry"));
  if (origins.some((origin) => isLoopbackHost(new URL(origin).host))) invalid("SEIRA_CLOUD_LEGACY_ORIGINS must not name a loopback address");
  return [...new Set(origins)].filter((origin) => origin !== publicOrigin);
}

/** Null on any machine that is not a Cloud home; throws, so the server refuses to start, on a partial or invalid one. */
export function cloudHomeConfiguration(env: NodeJS.ProcessEnv = process.env): CloudHomeConfig | null {
  if (!cloudHomeConfigured(env)) return null;
  if (env.SEIRA_DESKTOP_PARENT === "1") invalid("the desktop app cannot run as a Cloud home machine");
  if (hostedWorkspaceConfigured(env)) invalid("a Cloud home is not a hosted team workspace; remove SEIRA_ADMIN_URL, SEIRA_ADMIN_WORKSPACE and SEIRA_ADMIN_MEMBERSHIP");
  const role = env.SEIRA_CLOUD_ROLE;
  if (role !== "home" && role !== "team") invalid('SEIRA_CLOUD_ROLE must be "home" or "team"; this image runs the home machine');
  const team = role === "team" ? cloudTeamConfiguration(env) : null;
  const machineId = env.SEIRA_CLOUD_MACHINE_ID ?? "";
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{2,127}$/.test(machineId)) invalid("SEIRA_CLOUD_MACHINE_ID must be the Admin's machine id (letters, digits, dashes)");
  const adminOrigin = exactHttpsOrigin(env.SEIRA_CLOUD_ADMIN_URL, "SEIRA_CLOUD_ADMIN_URL");
  const publicOrigin = exactHttpsOrigin(env.SEIRA_PUBLIC_URL, "SEIRA_PUBLIC_URL");
  const legacy = legacyOrigins(env.SEIRA_CLOUD_LEGACY_ORIGINS, publicOrigin);
  const bootstrapSecret = env.SEIRA_CLOUD_BOOTSTRAP_SECRET ?? "";
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(bootstrapSecret)) invalid("SEIRA_CLOUD_BOOTSTRAP_SECRET must be at least 256 bits of base64url");
  const warnings: string[] = [];
  const ignored = CLOUD_IGNORED_KEYS.filter((key) => env[key] !== undefined);
  if (ignored.length) warnings.push(`ignoring ${ignored.join(", ")}: Cloud Pro includes no AI; people sign in with their own Claude or ChatGPT account, or an API key`);
  return { role, team, machineId, adminOrigin, publicOrigin, legacyOrigins: legacy, bootstrapSecret, warnings };
}

const TEAM_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
// oxlint-disable-next-line no-control-regex
const TEAM_NAME = /^[^\x00-\x1f\x7f]{1,80}$/;
const TEAM_LANGUAGE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/;

/** A Team Cloud boots with the Admin's team id and the team's name, and answers by that name. */
function cloudTeamConfiguration(env: NodeJS.ProcessEnv): CloudTeam {
  const id = env.SEIRA_CLOUD_TEAM_ID ?? "";
  if (!TEAM_ID.test(id)) invalid("SEIRA_CLOUD_TEAM_ID must be the Admin's team id (letters, digits, dashes)");
  const name = (env.SEIRA_CLOUD_TEAM_NAME ?? "").trim();
  if (!TEAM_NAME.test(name)) invalid("SEIRA_CLOUD_TEAM_NAME must be the team's name (1 to 80 characters)");
  // A language the app doesn't know is ignored rather than refused: the Team Cloud still boots, in its own default.
  const language = (env.SEIRA_CLOUD_TEAM_LANGUAGE ?? "").trim().toLowerCase();
  return { id, name, ...(TEAM_LANGUAGE.test(language) ? { language } : {}) };
}

export { CLOUD_HOME_SECRET_KEYS, CLOUD_SECRETS_FD_ENV, cloudHomeSecrets, takeCloudSecrets, withoutCloudSecrets } from "./cloud-secrets.ts";

export function withoutIgnoredCloudKeys(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const kept = { ...env };
  for (const key of CLOUD_IGNORED_KEYS) delete kept[key];
  return kept;
}

export { cloudHomeOffersPlace } from "../shared/cloud-home.ts";

/** In the person's words; a turn's error shows 160 characters, so each fits. */
export function cloudHomePlaceRefusal(place: Surface): string | undefined {
  if (place === "local") return "This computer isn't a place in the Cloud. Set Works on to Auto, Cloud desktop or Browser; your own computer is reached while Seira is open on it.";
  if (place === "vm") return "Cloud bots can't use a private desktop. Set Works on to Auto, Cloud desktop or Browser.";
  return undefined;
}

/** Recorded once in this Cloud's own onboarding record, which never travels with Move to Cloud, so moved-in turns never count. */
export function firstCloudTurnPatch(turn: { cloudHome: boolean; recorded: string | undefined; ok: boolean; known: boolean; now?: Date }): { onboarding: { firstTurnAt: string } } | null {
  if (!turn.cloudHome || turn.recorded || !turn.ok || !turn.known) return null;
  return { onboarding: { firstTurnAt: (turn.now ?? new Date()).toISOString() } };
}

/** Must match the Cloud service's request signature. `target` is the path and query exactly as the Admin sent them. */
export function cloudRequestSignature(secret: string, timestamp: string, nonce: string, method: string, target: string, body: Buffer | string): string {
  // The signed method and target bind the request to its route.
  const bodyHash = createHash("sha256").update(body).digest("base64url");
  return createHmac("sha256", secret).update(`v1\n${timestamp}\n${nonce}\n${method}\n${target}\n${bodyHash}`).digest("base64url");
}

export function cloudPairingSignature(secret: string, timestamp: string, nonce: string, body: Buffer | string): string {
  return cloudRequestSignature(secret, timestamp, nonce, "POST", CLOUD_PAIRING_PATH, body);
}

export type CloudRequestRefusal = "invalid_signature" | "stale_request" | "replayed_request" | "busy";
export type CloudRequestVerdict = { ok: true } | { ok: false; status: 401 | 503; error: CloudRequestRefusal };

export interface CloudSignedClockOptions {
  now?: () => number;
  monoNow?: () => number;
  startedAt?: number;
  startedMono?: number;
  clockStore?: CloudSignedClockStore;
}

const CLOCK_TOLERANCE_MS = 5000;

function clockContinuous(wall: number, mono: number, startedAt: number, startedMono: number): boolean {
  const elapsed = mono - startedMono;
  return elapsed >= 0 && Math.abs(wall - startedAt - elapsed) <= CLOCK_TOLERANCE_MS;
}

/**
 * The wall and monotonic clocks at one start point. A Cloud that sleeps suspends the machine and resumes the same
 * process, and `performance.now()` does not count the suspended time. An NTP step has the same effect. The two clocks then
 * differ for good, so fixed anchors would refuse every later request until a restart. After a break, the anchors move to
 * the present: that one request is refused and the next one is judged on the new anchors, as after a restart.
 */
function createClockAnchor(startedAt: number, startedMono: number) {
  return {
    get startedAt() { return startedAt; },
    get startedMono() { return startedMono; },
    /** False for the request that finds a break; the anchors then already hold the present. */
    check(wall: number, mono: number): boolean {
      if (clockContinuous(wall, mono, startedAt, startedMono)) return true;
      startedAt = wall;
      startedMono = mono;
      return false;
    },
  };
}

function clockWarning(): () => void {
  let warned = false;
  return () => {
    if (!warned) console.warn("Cloud signed clock continuity is not available.");
    warned = true;
  };
}

function timestampOutsideWindow(timestamp: number, wall: number): boolean {
  return timestamp < wall / 1000 - CLOUD_PAIRING_SKEW_S || timestamp > wall / 1000 + CLOUD_SIGNED_FUTURE_S;
}

export interface CloudSignedClockStore {
  refusal(timestamp: number): "busy" | "stale_request" | null;
  accept(timestamp: number): boolean;
}

// The presence of an environment identity or session state from an earlier boot prevents fresh setup.
export function cloudSignedHomeWasSetUp(dir: string): boolean {
  return ["environment-id", "sessions.json", "sessions.json.open"].some((name) => {
    try { lstatSync(join(dir, name)); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code !== "ENOENT"; }
  });
}

/**
 * The files, by name in the data directory, that the Admin's signed requests change or that a set-up home keeps from them:
 * pairing and session state (`sessions.json`, `sessions.json.open`, `environment-id`), the plan (`cloud-plan-tier.json`,
 * `routine-holds.json`), the sleep handshake (`cloud-sleep.json`) and the team rules nudge (`team-policy.json`). The
 * member-left request deletes files under `people/`, so it leaves no mtime to read.
 */
export const CLOUD_SIGNED_STATE_FILES = ["environment-id", "sessions.json", "sessions.json.open", "cloud-plan-tier.json", "routine-holds.json", "cloud-sleep.json", "team-policy.json"] as const;

/** The newest mtime in ms of those files that exist (0 when none does), or null when one cannot be read for a reason other than being absent. */
export function cloudSignedStateNewestMtimeMs(dir: string): number | null {
  let newest = 0;
  for (const name of CLOUD_SIGNED_STATE_FILES) {
    try { newest = Math.max(newest, statSync(join(dir, name)).mtimeMs); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") continue;
      console.warn(`Cloud signed state file ${name} cannot be read (${code ?? "error"}).`);
      return null;
    }
  }
  return newest;
}

export const CLOUD_SIGNED_CLOCK_INIT_FILE = "cloud-signed-clock.init";

/** Names the bootstrap secret without holding it: the init marker records which credentials a clock record belongs to. */
export function cloudSignedKeyFingerprint(secret: string): string {
  return createHash("sha256").update(`seira-cloud-signed-clock-key-v1\n${secret}`).digest("base64url");
}

type InitMarker = { state: "absent" } | { state: "unreadable" } | { state: "present"; key: string };

function readInitMarker(file: string): InitMarker {
  let text: string;
  try { text = readFileSync(file, "utf8"); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? { state: "absent" } : { state: "unreadable" }; }
  try {
    const value = JSON.parse(text) as { v?: unknown; key?: unknown } | null;
    if (value?.v === 1 && typeof value.key === "string" && /^[A-Za-z0-9_-]{43}$/.test(value.key)) return { state: "present", key: value.key };
  } catch { /* corrupt: the same as any other marker that cannot be trusted */ }
  return { state: "unreadable" };
}

function syncDirectory(dir: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(dir, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/**
 * The host clock (NTP) is trusted at boot. Fail closed if continuity cannot be proved.
 *
 * Two files in the data directory hold the state: the clock record (`cloud-signed-clock.json`), the high-water of the
 * signed timestamps that were accepted, and the init marker (`cloud-signed-clock.init`), written after the record is first
 * persisted. The marker holds a fingerprint of the bootstrap secret (never the secret), so a record that is lost can be
 * told from a home that never had one. Boot decisions, for a given `keyFingerprint`:
 *   - record missing, marker for the same key: the record is lost on a home that had one. The store stays closed for good.
 *     The remedy is to rotate the Cloud credentials: the marker then names another key and, as the record is missing, the home starts fresh.
 *   - record missing, marker for another key: the secret was rotated, so no old signed request is valid. Start fresh.
 *   - marker unreadable or corrupt: closed, whatever the record says.
 *   - record missing, no marker, set-up markers present: a home from before this marker. The migration bound below applies.
 *   - record present, no marker or another key: keep the record (the high-water never goes down) and write the marker.
 * A marker write that fails keeps the store closed, as a failed record write does.
 *
 * Migration bound, only for a record that is missing on a set-up home that has no init marker. This protects against a
 * request that was signed for an earlier boot being accepted again: the record is the only proof of how far the signed
 * timestamps went. The bound is the later of the boot wall clock and the newest mtime of the state files that signed
 * requests change (CLOUD_SIGNED_STATE_FILES), plus CLOUD_SIGNED_FUTURE_S, rounded up to a whole second. No request is
 * accepted before the wall clock passes it, and none at or below it afterwards. A host clock that is behind that state
 * stays closed until it catches up, and a state file that cannot be read keeps the store closed, as a corrupt record does.
 *
 * Accepted residuals, each with the same remedy (rotate the Cloud bootstrap secret): (a) an upgrade from before the marker
 * depends on this bound and on a trusted boot clock; (b) a record and a marker that are both lost while the set-up
 * markers stay count as such an upgrade; (c) a full data-dir restore from an old backup brings old files and old mtimes.
 */
export function createCloudSignedClockStore(options: CloudSignedClockOptions & { dir: string; wasSetUp?: boolean; /** cloudSignedKeyFingerprint of the bootstrap secret; production always passes it. */ keyFingerprint?: string }): CloudSignedClockStore {
  const now = options.now ?? Date.now;
  const monoNow = options.monoNow ?? (() => performance.now());
  const startedAt = options.startedAt ?? SIGNED_STARTED_AT;
  const anchor = createClockAnchor(startedAt, options.startedMono ?? SIGNED_STARTED_MONO);
  const file = join(options.dir, "cloud-signed-clock.json");
  let previous = 0;
  let migrationUntilMs = 0;
  let readable = true;
  let missing = false;
  const fingerprint = options.keyFingerprint;
  const initFile = join(options.dir, CLOUD_SIGNED_CLOCK_INIT_FILE);
  const marker: InitMarker | null = fingerprint === undefined ? null : readInitMarker(initFile);
  let warnedAtBoot = false;
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as { v?: unknown; highWaterMs?: unknown; migrationUntilMs?: unknown } | null;
    if (value?.v !== 1 || typeof value.highWaterMs !== "number" || !Number.isSafeInteger(value.highWaterMs) || value.highWaterMs < 0 ||
      (value.migrationUntilMs !== undefined && value.migrationUntilMs !== value.highWaterMs)) {
      throw new Error("Invalid clock record");
    }
    previous = value.highWaterMs;
    migrationUntilMs = value.migrationUntilMs === undefined ? 0 : previous;
  } catch (error) {
    missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    readable = missing;
  }
  if (marker?.state === "unreadable") {
    console.warn("Cloud signed clock init marker cannot be read.");
    warnedAtBoot = true;
    readable = false;
  }
  let rotated = false;
  if (readable && missing && marker?.state === "present") {
    if (marker.key === fingerprint) {
      console.warn("Cloud signed clock record is lost on a home that had one. Rotate the Cloud credentials.");
      warnedAtBoot = true;
      readable = false;
    } else rotated = true;
  }
  // A home that has signed-route state must wait for the previous timestamp range to expire. The state files tell
  // how late that range can reach, even when the host clock is behind it. A rotated secret needs no wait.
  if (readable && missing && !rotated && (options.wasSetUp ?? cloudSignedHomeWasSetUp(options.dir))) {
    console.warn("Cloud signed clock record is missing on a set-up home.");
    const newest = cloudSignedStateNewestMtimeMs(options.dir);
    if (newest === null) readable = false;
    else previous = migrationUntilMs = Math.ceil(Math.max(startedAt, newest) / 1000) * 1000 + CLOUD_SIGNED_FUTURE_S * 1000;
  }
  let highWater = previous;
  let minimumRetryMs = 0;
  let warnedPersist = false;
  const warnClock = clockWarning();

  function persist(next: number, migration = 0): boolean {
    try {
      writeFileAtomic(file, JSON.stringify({ v: 1, highWaterMs: next, ...(migration ? { migrationUntilMs: migration } : {}) }) + "\n", { mode: 0o600 });
      // Sync the directory after the atomic rename to make the timestamp durable on the Cloud host.
      syncDirectory(options.dir);
      highWater = next;
      minimumRetryMs = 0;
      warnedPersist = false;
      return true;
    } catch {
      // A failed sync can leave the new file in place. Do not replace it with a lower timestamp.
      minimumRetryMs = Math.max(minimumRetryMs, next);
      if (!warnedPersist) console.warn("Cloud signed clock storage is not available.");
      warnedPersist = true;
      return false;
    }
  }

  // The marker comes after the record is persisted, so a marker never exists for a record that was not written.
  function persistMarker(): boolean {
    try {
      writeFileAtomic(initFile, JSON.stringify({ v: 1, key: fingerprint }) + "\n", { mode: 0o600 });
      syncDirectory(options.dir);
      return true;
    } catch {
      console.warn("Cloud signed clock init marker cannot be written.");
      return false;
    }
  }

  // An invalid or unreadable record keeps the gate closed for good. A restart is the only way to leave that state.
  let storeReady = readable;
  if (!storeReady && !warnedAtBoot) warnClock();
  // Create the first durable record before the server can accept a signed request.
  if (storeReady && missing) storeReady = persist(previous, migrationUntilMs);
  // Then the marker, for a first record and for a record that an earlier version wrote or another key owned.
  if (storeReady && marker && !(marker.state === "present" && marker.key === fingerprint)) storeReady = persistMarker();

  return {
    refusal(timestamp) {
      const wall = now();
      if (!anchor.check(wall, monoNow())) {
        // A suspend or a clock step broke continuity. Raise the bound as a restart would, and refuse only this request.
        previous = Math.max(previous, highWater, minimumRetryMs);
        warnClock();
        return "busy";
      }
      // Checked on each request, not only at boot: a clock behind the stored bound is refused until it catches up.
      if (wall + CLOUD_SIGNED_FUTURE_S * 1000 < previous) { warnClock(); return "busy"; }
      if (!storeReady || (migrationUntilMs !== 0 && wall <= migrationUntilMs)) return "busy";
      // The timestamp must be greater than the bound from the last boot.
      if (timestamp * 1000 <= previous) return "stale_request";
      return timestampOutsideWindow(timestamp, wall) ? "stale_request" : null;
    },
    accept(timestamp) {
      const ms = timestamp * 1000;
      if (ms < minimumRetryMs) return false;
      // Save only an increase in the accepted timestamp before the operation can run.
      if (ms <= highWater) return true;
      return persist(ms);
    },
  };
}

/** One route's verifier, with its own used nonces. Signature first (constant time), then clock and nonce. */
export function createCloudRequestVerifier(options: { secret: string } & CloudSignedClockOptions) {
  const now = options.now ?? Date.now;
  const monoNow = options.monoNow ?? (() => performance.now());
  // Production always passes the shared store. Without one, this verifier keeps its own anchors and re-anchors after a break.
  const anchor = createClockAnchor(options.startedAt ?? SIGNED_STARTED_AT, options.startedMono ?? SIGNED_STARTED_MONO);
  const warnClock = clockWarning();
  const nonces = new Map<string, number>();
  return {
    get nonceCount() { return nonces.size; },
    verify(input: { timestamp: string | undefined; nonce: string | undefined; signature: string | undefined; method: string; target: string; body: Buffer | string }): CloudRequestVerdict {
      const timestamp = input.timestamp ?? "", nonce = input.nonce ?? "";
      const presented = /^v1=([A-Za-z0-9_-]{43})$/.exec(input.signature ?? "")?.[1];
      const expected = Buffer.from(cloudRequestSignature(options.secret, timestamp, nonce, input.method, input.target, input.body), "base64url");
      const given = presented ? Buffer.from(presented, "base64url") : Buffer.alloc(expected.length);
      const matches = given.length === expected.length && timingSafeEqual(given, expected);
      if (!presented || !matches || !/^\d{1,12}$/.test(timestamp) || !/^[A-Za-z0-9_-]{16,128}$/.test(nonce)) return { ok: false, status: 401, error: "invalid_signature" };
      const at = monoNow();
      let refusal: "busy" | "stale_request" | null;
      if (options.clockStore) refusal = options.clockStore.refusal(Number(timestamp));
      else {
        const wall = now();
        if (anchor.check(wall, at)) refusal = timestampOutsideWindow(Number(timestamp), wall) ? "stale_request" : null;
        else { warnClock(); refusal = "busy"; }
      }
      if (refusal) return { ok: false, status: refusal === "busy" ? 503 : 401, error: refusal };
      for (const [seen, until] of nonces) if (until <= at) nonces.delete(seen);
      if (nonces.has(nonce)) return { ok: false, status: 401, error: "replayed_request" };
      if (nonces.size >= MAX_NONCES) return { ok: false, status: 503, error: "busy" };
      // The nonce check, durable timestamp update and nonce record must run without an async gap.
      // A failed durable write must not consume the nonce or permit the operation.
      if (options.clockStore && !options.clockStore.accept(Number(timestamp))) return { ok: false, status: 503, error: "busy" };
      nonces.set(nonce, at + CLOUD_PAIRING_NONCE_MS);
      return { ok: true };
    },
  };
}

export interface CloudPairingResult {
  status: 200 | 400 | 401 | 403 | 429 | 503;
  body: Record<string, unknown>;
}

/** The label and lifetime that a signed request may give its sign-in window. */
export function signInWindowFields({ label, ttlSeconds }: { label?: unknown; ttlSeconds?: unknown }): { ok: true; label?: string; ttlSeconds?: number } | { ok: false; error: "invalid_label" | "invalid_ttl" } {
  // oxlint-disable-next-line no-control-regex
  if (label !== undefined && (typeof label !== "string" || label.length > 80 || /[\x00-\x1f\x7f]/.test(label))) return { ok: false, error: "invalid_label" };
  if (ttlSeconds !== undefined && (!Number.isSafeInteger(ttlSeconds) || (ttlSeconds as number) < 1)) return { ok: false, error: "invalid_ttl" };
  return { ok: true, ...(label?.trim() ? { label: label.trim() } : {}), ...(ttlSeconds === undefined ? {} : { ttlSeconds: ttlSeconds as number }) };
}

type PairingSessions = Pick<SessionRegistry, "openPairing" | "revokeMember" | "attemptAllowed" | "noteFailure" | "clearFailures">;

export function createCloudPairing(options: {
  secret: string;
  sessions: PairingSessions;
  /** The team this machine serves: then every pairing body must carry the Admin's `member` claim. */
  team?: CloudTeam | null;
  /** The team's rule turned remote access off: a User's browser sign-in is refused (an Owner's and an Admin's stay: the
   * rule is theirs to change, and their admin pages open in a browser). */
  memberBrowserOff?: () => boolean;
  /** The claim's `member.invitedBy` (additive): who invited this member, for their welcome (team-welcome.ts). */
  invited?: (member: string, by: string) => void;
} & CloudSignedClockOptions) {
  const { sessions } = options;
  const verifier = createCloudRequestVerifier(options);
  return {
    /** A bad signature counts toward the pairing lockout; clock, nonce and body are checked before anything opens. Nothing is logged. */
    handle(input: { timestamp: string | undefined; nonce: string | undefined; signature: string | undefined; body: Buffer; source: string }): CloudPairingResult {
      const lock = sessions.attemptAllowed(input.source);
      if (!lock.ok) return { status: 429, body: { error: "rate_limited", retryAfterSeconds: Math.ceil(lock.retryAfterMs / 1000) } };
      const verdict = verifier.verify({ ...input, method: "POST", target: CLOUD_PAIRING_PATH });
      if (!verdict.ok && verdict.error === "invalid_signature") sessions.noteFailure(input.source);
      else sessions.clearFailures(input.source);
      if (!verdict.ok) return { status: verdict.status, body: { error: verdict.error } };
      let parsed: unknown;
      try { parsed = input.body.length ? JSON.parse(input.body.toString("utf8")) : {}; } catch { return { status: 400, body: { error: "invalid_body" } }; }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { status: 400, body: { error: "invalid_body" } };
      const { label, ttlSeconds, purpose, owner, team: claimedTeam, member: claimedMember } = parsed as { label?: unknown; ttlSeconds?: unknown; purpose?: unknown; owner?: unknown; team?: unknown; member?: unknown };
      // A My Cloud is one person's: a team claim has no meaning there and is refused rather than ignored.
      if (!options.team && (claimedTeam !== undefined || claimedMember !== undefined)) return { status: 400, body: { error: "not_a_team" } };
      const claim = options.team ? parseMemberClaim(parsed as Record<string, unknown>, options.team) : null;
      if (claim && !claim.ok) return { status: 400, body: { error: claim.error } };
      const member = claim?.ok ? claim.member : null;
      const invitedBy = member ? teamMemberEmail((parsed as { member?: { invitedBy?: unknown } }).member?.invitedBy) : null;
      const fields = signInWindowFields({ label, ttlSeconds });
      if (!fields.ok) return { status: 400, body: { error: fields.error } };
      if (purpose !== undefined && purpose !== "browser") return { status: 400, body: { error: "invalid_purpose" } };
      const browser = purpose === "browser";
      // The sign-in page shows this owner before the person continues: one printable-ASCII address, no `<` or `>`.
      if ((browser || owner !== undefined) && (typeof owner !== "string" || owner.length > 254 || !OWNER_EMAIL.test(owner))) {
        return { status: 400, body: { error: "invalid_owner" } };
      }
      if (browser && member?.role === "member" && options.memberBrowserOff?.()) return { status: 403, body: { error: "remote_access_off" } };
      const ttl = Math.min(fields.ttlSeconds ?? CLOUD_PAIRING_DEFAULT_TTL_S, browser ? CLOUD_BROWSER_SIGN_IN_MAX_TTL_S : CLOUD_PAIRING_MAX_TTL_S);
      if (member) sessions.revokeMember(member.email, member.role);
      if (member && invitedBy && invitedBy !== member.email) {
        try { options.invited?.(member.email, invitedBy); } catch { /* the welcome names nobody; the pairing goes on */ }
      }
      const opened = sessions.openPairing({
        scopes: member ? teamRoleScopes(member.role) : ["admin", "client"],
        label: fields.label ?? "Seira Cloud",
        ttlMs: ttl * 1000,
        browser,
        ...(browser ? { owner: owner as string } : {}),
        ...(member ? { member } : {}),
        device: "computer",
      });
      // Saying `purpose` back tells the Admin this machine made a browser sign-in; an older machine ignores it.
      if (browser) return { status: 200, body: { credential: opened.credential, expiresAt: opened.expiresAt, purpose: "browser" } };
      return { status: 200, body: { code: formatPairingCode(opened.code), credential: opened.credential, expiresAt: opened.expiresAt } };
    },
  };
}

/** The exact bytes the Admin signed, bounded. */
export function readSignedBody(req: IncomingMessage, limit = 4096): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0, done = false;
    req.on("data", (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) { done = true; reject(new PublicError("body too large", 413)); return; }
      chunks.push(chunk);
    });
    req.on("end", () => { if (!done) { done = true; resolve(Buffer.concat(chunks)); } });
    req.on("error", (error) => { if (!done) { done = true; reject(Object.assign(error, { status: 400 })); } });
  });
}

// useradd seeds these shell files and a fresh Fly volume carries lost+found; anything else is someone's data.
const ADOPTABLE = new Set(["lost+found", ".bash_logout", ".bashrc", ".profile"]);

/** Binds the volume to this machine on first boot and refuses any other machine's after; never deletes or rewrites data. */
export function prepareCloudHomeVolume(home: string, machineId: string): "new" | "existing" {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const marker = join(home, CLOUD_HOME_MARKER);
  if (existsSync(marker)) {
    const stat = lstatSync(marker);
    let saved: unknown;
    try {
      if (!stat.isFile() || stat.size > 4096) throw new Error();
      saved = JSON.parse(readFileSync(marker, "utf8"));
    } catch { throw new Error("This volume's Cloud marker is unreadable. No data was changed."); }
    if ((saved as { machine?: unknown })?.machine !== machineId) throw new Error("This volume belongs to another Cloud machine. No data was changed.");
    return "existing";
  }
  if (readdirSync(home).some((name) => !ADOPTABLE.has(name))) {
    throw new Error("Refusing to adopt a data volume that was not made for this Cloud machine. No data was changed.");
  }
  writeFileAtomic(marker, JSON.stringify({ version: 1, machine: machineId }) + "\n", { mode: 0o600 });
  return "new";
}

/** What the edge proxy may answer for: the machine's own public name. */
export function cloudHomeHost(config: Pick<CloudHomeConfig, "publicOrigin">): string {
  return new URL(config.publicOrigin).hostname;
}
