// The server's half of the Update server button. A server in a container cannot replace its own image, so it only leaves
// a file in the request folder its host gave it; root's deploy/update-runner.sh on the host sees the file, runs update.sh
// as an owner would (an npm service does the same through deploy/service-update-runner.sh) and writes how that ended into the status folder, which this container sees read-only.
//
// SECURITY: any process that runs as the server user can write a request. The host must validate the offer again.
// Only the host can select a backup. A request cannot specify a path, volume, image or version.
import { randomUUID } from "node:crypto";
import { accessSync, constants, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { ensurePrivateDir } from "./data-dir.ts";
import { join } from "node:path";

import type { ServerUpdateBackup, ServerUpdateOutcome, ServerUpdateReason, ServerUpdateRequest, ServerUpdateRun, ServerUpdateStatus, ServerUpdateStorage } from "../shared/server-update.ts";
import { adminActionRecordedStrictly, recordAdminAction, type AdminActor } from "./admin-activity.ts";
import { writeFileAtomic, writeFileDurably } from "./atomic.ts";
import { LIFECYCLE_HOLD_TEXT, turnCount, type ServerLifecycle } from "./server-lifecycle.ts";
import { isNewerVersion, updateCommand, type InstallKind, type UpdateCheck } from "./update-check.ts";

/** Where a Docker install mounts the two folders (deploy/install.sh's compose.yaml, update-runner.sh's override):
 * `request` (writable) and `status` (read-only). SEIRA_SERVER_UPDATE_DIR names another place. */
export const SERVER_UPDATE_DIR = "/run/seira-update";
/** Where an npm install's host runner (deploy/service-update-runner.sh) keeps the same two folders. */
export const SERVICE_UPDATE_DIR = "/var/lib/seira-update";
export const SERVER_UPDATE_DIR_ENV = "SEIRA_SERVER_UPDATE_DIR";
/** One request per five minutes; the runner on the host keeps its own, shorter gap. */
export const REQUEST_GAP_MS = 5 * 60_000;
/** A request the host has not taken by then is taken back, reported as never started, and may be made again. */
export const START_WAIT_MS = 2 * 60_000;
/** The longest a runner run can last: the host's service manager stops it then (TimeoutStartSec of the unit that
 * deploy/update-runner.sh, 4 h, or deploy/service-update-runner.sh, 2 h, installs), plus a margin for the stop. */
export const RUN_LIMIT_MS = { docker: 4 * 60 * 60_000 + 5 * 60_000, service: 2 * 60 * 60_000 + 5 * 60_000 } as const;
/** How long the outcome of the last request is shown. */
const SHOWN_FOR_MS = 60 * 60_000;
/** How often a request that has not ended is looked at again when no one asks. */
const REFRESH_MS = 30_000;
/** How long a probe may wait for its answer; after it the owner close writes a new probe. */
const PROBE_LIMIT_MS = 2 * 60_000;
/** How long an update stays uncertain before this server, which runs the version it asked for, asks the runner whether
 * anything runs now. Only an idle answer then ends the update: the time alone never does. */
export const CONFIRM_AFTER_MS = 30 * 60_000;
/** The gap between those questions while the runner gives no idle answer. */
export const CONFIRM_GAP_MS = 10 * 60_000;
const REQUEST_ACTION = "update.server";
const DONE_ACTION = "update.server-done";
const FAILED_ACTION = "update.server-failed";
const UNCONFIRMED_ACTION = "update.server-unconfirmed";
const OPERATION_ID = /^[A-Za-z0-9-]{8,64}$/;
export const BACKUP_OFFER = /^[a-f0-9]{32}$/;
const OFFER_LIMIT_MS = 15 * 60_000;
// The host accepts at most 80 bytes, including both line feed characters and the 40-byte cleanup field.
export const CLEANUP_ID_LIMIT = 38;
const PENDING_FILE = "server-update.json";

const REASONS: readonly ServerUpdateReason[] = ["busy", "refused", "older", "held", "too-soon", "no-updater", "failed", "not-retried", "stale", "unreleased", "unsafe", "no-room"];
export type HostResult = "updated" | "rolled-back" | "rollback-failed" | ServerUpdateReason;
const RESULTS: readonly HostResult[] = ["updated", "rolled-back", "rollback-failed", ...REASONS];

/** `release`: the running image is labelled with a released version (false for a build of main); true too while no container has run yet (`unknown`). */
/** `ops`: the runner writes the operation id of a request back into its report (`op`); only such a runner can confirm an outcome. */
export interface HostRunner { layout: "installer" | "compose" | "service"; dir: string; held: boolean; release: boolean; ops: boolean; /** The runner answers a probe: it says whether anything runs now. */ probe?: boolean; unit?: string; cleanup?: boolean; /** It keeps the record of a clone when it puts the data back. */ clone?: true }
/** `op`: the operation id of the request this run took, as the runner read it from the request. */
export interface HostRun extends ServerUpdateStorage { run: number; state: "running" | "done"; result?: HostResult; at: number; version?: string; detail?: string; op?: string; offer?: ServerUpdateBackup }
export interface HostFacts {
  runner: HostRunner | null;
  /** This server can leave a file in the request folder. */
  writable: boolean;
  last: HostRun | null;
}

const END_PROOFS = ["host", "rejected", "withdrawn", "unsent", "owner"] as const;

/** How a request ended, decided once and kept. `by` is what proves the end: `host`, the runner reported it, with the
 * operation id of this request; `rejected`, the runner wrote a receipt for this id that says it did not start it;
 * `withdrawn`, this server took its request file back before the host took it; `unsent`, an end that older versions wrote
 * for a request file that was never written (never written now); `owner`, an admin closed an update whose outcome stayed
 * uncertain, and the host said it is idle. `host` with the outcome `unconfirmed`: nothing runs on the host now, and no
 * report says how this update ended. A time limit, a missing request file, a failed write or a restart of the host
 * never ends a request: it leaves it uncertain, and the hold stays. */
export interface UpdateEnd extends ServerUpdateStorage {
  at: number;
  by: typeof END_PROOFS[number];
  outcome: ServerUpdateOutcome;
  reason?: ServerUpdateReason;
  to?: string;
  target?: string;
  detail?: string;
  /** For `owner`: the admin who closed the update. */
  resolver?: AdminActor;
}

/** What this server asked for, kept in its data folder so the answer is known after the restart. */
export interface PendingUpdate {
  at: number;
  /** The runner's run number when it was asked: a higher one is this request's. */
  baseline: number;
  from: string;
  id?: string;
  /** The version this server's own check offered when it was asked. */
  target?: string;
  actor?: AdminActor;
  cleanupRequested?: true;
  /** When this server first found its request file gone: the host took it then or before. */
  takenAt?: number;
  /** Set once the request can't be confirmed any more by waiting alone: the host took it, then neither reported it with
   * this request's id nor kept running within the limit of its runner. The hold stays; a report with this id, or an
   * admin, ends it. */
  uncertain?: { at: number };
  /** The probe this server asked the runner to answer, to learn whether anything runs now. Only an "idle" answer to this
   * id, from after `at`, lets an admin close an uncertain update. */
  probe?: { id: string; at: number };
  ended?: UpdateEnd;
  /** Both activity rows of this request, the request and how it ended, are on disk. */
  recorded?: true;
}

/** The runner's receipt for one operation id, written before it runs anything: accepted, or rejected (never started). */
export interface HostReceipt {
  op: string;
  /** `accepted` never ends a hold. `rejected`, or `idle` for a probe, does. */
  state: "accepted" | "rejected" | "idle";
  /** `probe`: the answer to a probe request. */
  kind?: "probe";
  at: number;
  /** For a probe answer: the last operation the runner handled, and how it ended. */
  last?: string;
  outcome?: string;
}

function fields(text: string | null): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of (text ?? "").slice(0, 4096).split("\n")) {
    const match = /^([a-z]+)=([^\n]*)$/.exec(line.trim());
    if (match && !out.has(match[1]!)) out.set(match[1]!, match[2]!);
  }
  return out;
}

function readText(path: string): string | null {
  try { return readFileSync(path, "utf8"); } catch { return null; }
}

export function parseRunner(text: string | null): HostRunner | null {
  const f = fields(text);
  const layout = f.get("layout");
  const dir = f.get("dir");
  if ((layout !== "installer" && layout !== "compose" && layout !== "service") || !dir || !/^\/[A-Za-z0-9/._-]{0,200}$/.test(dir)) return null;
  const unit = f.get("unit");
  return {
    layout, dir, held: f.get("held") === "yes", release: f.get("release") !== "no", ops: f.get("ops") === "yes", probe: f.get("probe") === "yes",
    ...(f.get("clone") === "yes" ? { clone: true as const } : {}),
    ...(layout !== "service" && f.get("cleanup") === "yes" ? { cleanup: true } : {}),
    ...(layout === "service" ? { unit: unit && /^[A-Za-z0-9@._-]{1,64}$/.test(unit) ? unit : "seira" } : {}),
  };
}

function storageResult({ space, storageError, backupRemoved }: ServerUpdateStorage): ServerUpdateStorage {
  const result: ServerUpdateStorage = {};
  if (space && Number.isSafeInteger(space.neededMiB) && Number.isSafeInteger(space.freeMiB) && space.neededMiB > space.freeMiB && space.freeMiB >= 0) {
    result.space = { neededMiB: space.neededMiB, freeMiB: space.freeMiB };
  }
  if (storageError === "create" || storageError === "measure" || storageError === "journal" || storageError === "changed" || storageError === "remove") result.storageError = storageError;
  if (backupRemoved === true) result.backupRemoved = true;
  return result;
}

function hostStorage(f: Map<string, string>, result: HostResult | undefined, at: number): ServerUpdateStorage & { offer?: ServerUpdateBackup } {
  const value = (key: string) => /^\d{1,12}$/.test(f.get(key) ?? "") ? Number(f.get(key)) : NaN;
  const storage = storageResult({
    space: result === "no-room" ? { neededMiB: value("needed"), freeMiB: value("free") } : undefined,
    storageError: f.get("storage") as ServerUpdateStorage["storageError"],
    backupRemoved: f.get("removed") === "yes",
  });
  const token = f.get("offer");
  const createdAt = value("created") * 1000;
  const sizeMiB = value("size");
  if (storage.space && !f.has("storage") && !f.has("removed") && token && BACKUP_OFFER.test(token)
    && createdAt > 0 && createdAt <= at && sizeMiB >= storage.space.neededMiB - storage.space.freeMiB) {
    return { ...storage, offer: { createdAt, sizeMiB, token } };
  }
  return storage;
}

export function parseRun(text: string | null): HostRun | null {
  const f = fields(text);
  const run = Number(f.get("run"));
  const at = Number(f.get("at"));
  const state = f.get("state");
  const result = f.get("result") as HostResult | undefined;
  if (!/^\d{1,9}$/.test(f.get("run") ?? "") || !/^\d{1,12}$/.test(f.get("at") ?? "")) return null;
  if (state !== "running" && state !== "done") return null;
  if (state === "done" && !(result && RESULTS.includes(result))) return null;
  const version = f.get("version");
  const detail = f.get("detail");
  const op = f.get("op");
  return {
    run, state, at: at * 1000, ...(op && OPERATION_ID.test(op) ? { op } : {}), ...(state === "done" ? { result } : {}), ...(version && /^\d+\.\d+\.\d+$/.test(version) ? { version } : {}),
    ...(detail && /^\/[A-Za-z0-9/._-]{0,200} [A-Za-z0-9._-]{1,64}:[A-Za-z0-9._-]{1,64} [0-7]{3,4}$/.test(detail) ? { detail } : {}),
    ...(state === "done" ? hostStorage(f, result, at * 1000) : {}),
  };
}

/** The host's last run, or null when there is none. Throws when its status exists and can't be read: unknown, not idle. */
function readHostRunStrictly(dir: string | undefined): HostRun | null {
  if (!dir) return null;
  let text: string;
  try {
    text = readFileSync(join(dir, "status", "last"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const run = parseRun(text);
  if (!run) throw new Error("the host's update status can't be read");
  return run;
}

/** The runner's receipt for the last request it looked at, or null when there is none. Throws when it exists and can't be
 * read: unknown, not "not accepted". */
function readHostReceiptStrictly(dir: string | undefined): HostReceipt | null {
  if (!dir) return null;
  let text: string;
  try {
    text = readFileSync(join(dir, "status", "receipt"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const f = fields(text);
  const op = f.get("op");
  const state = f.get("state");
  const kind = f.get("kind");
  if (!op || !OPERATION_ID.test(op) || (state !== "accepted" && state !== "rejected" && state !== "idle") || !/^\d{1,12}$/.test(f.get("at") ?? "")) throw new Error("the host's receipt can't be read");
  if ((state === "idle") !== (kind === "probe")) throw new Error("the host's receipt can't be read");
  const last = f.get("last");
  const outcome = f.get("outcome");
  return {
    op, state, ...(kind === "probe" ? { kind: "probe" as const } : {}), at: Number(f.get("at")) * 1000,
    ...(last && OPERATION_ID.test(last) ? { last } : {}), ...(outcome && /^[a-z-]{1,24}$/.test(outcome) ? { outcome } : {}),
  };
}

export function readHostFacts(dir: string | undefined): HostFacts {
  if (!dir) return { runner: null, writable: false, last: null };
  let writable = false;
  try {
    accessSync(join(dir, "request"), constants.W_OK);
    writable = true;
  } catch {
  }
  return { runner: parseRunner(readText(join(dir, "status", "runner"))), writable, last: parseRun(readText(join(dir, "status", "last"))) };
}

export function readPending(dataDir: string): PendingUpdate | null {
  try {
    return pendingFrom(readFileSync(join(dataDir, PENDING_FILE), "utf8"));
  } catch {
    return null;
  }
}

function endFrom(raw: unknown): UpdateEnd | null {
  if (!raw || typeof raw !== "object") return null;
  const end = raw as Partial<UpdateEnd>;
  if (typeof end.at !== "number" || !END_PROOFS.includes(end.by as UpdateEnd["by"]) || typeof end.outcome !== "string") return null;
  return {
    at: end.at, by: end.by!, outcome: end.outcome,
    ...storageResult(end),
    ...(typeof end.reason === "string" ? { reason: end.reason } : {}),
    ...(typeof end.to === "string" ? { to: end.to } : {}),
    ...(typeof end.target === "string" ? { target: end.target } : {}),
    ...(typeof end.detail === "string" ? { detail: end.detail } : {}),
    ...(end.resolver && typeof end.resolver === "object" ? { resolver: end.resolver } : {}),
  };
}

function pendingFrom(text: string): PendingUpdate | null {
  const raw = JSON.parse(text) as (Partial<PendingUpdate> & { ended?: unknown }) | null;
  if (!raw || typeof raw.at !== "number" || typeof raw.baseline !== "number" || typeof raw.from !== "string") return null;
  const ended = raw.ended === undefined ? undefined : endFrom(raw.ended);
  if (ended === null) return null;
  return {
    at: raw.at, baseline: raw.baseline, from: raw.from,
    ...(raw.cleanupRequested === true ? { cleanupRequested: true as const } : {}),
    ...(typeof raw.id === "string" ? { id: raw.id } : {}),
    ...(typeof raw.target === "string" ? { target: raw.target } : {}),
    ...(raw.actor && typeof raw.actor === "object" ? { actor: raw.actor } : {}),
    ...(typeof raw.takenAt === "number" ? { takenAt: raw.takenAt } : {}),
    ...(raw.uncertain && typeof raw.uncertain === "object" && typeof (raw.uncertain as { at?: unknown }).at === "number" ? { uncertain: { at: (raw.uncertain as { at: number }).at } } : {}),
    ...(raw.probe && typeof raw.probe === "object" && typeof (raw.probe as { id?: unknown }).id === "string" && typeof (raw.probe as { at?: unknown }).at === "number" ? { probe: { id: (raw.probe as { id: string }).id, at: (raw.probe as { at: number }).at } } : {}),
    ...(ended ? { ended } : {}),
    ...(raw.recorded === true ? { recorded: true as const } : {}),
  };
}

/** Like readPending, but a request file that exists and can't be read throws: the update state is unknown, not idle. */
function readPendingStrictly(dataDir: string): PendingUpdate | null {
  let text: string;
  try {
    text = readFileSync(join(dataDir, PENDING_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const pending = pendingFrom(text);
  if (!pending) throw new Error("the server update request can't be read");
  return pending;
}

function writePending(dataDir: string, pending: PendingUpdate): void {
  ensurePrivateDir(dataDir);
  writeFileDurably(join(dataDir, PENDING_FILE), JSON.stringify(pending), { mode: 0o600 });
}

function outcomeOf(result: HostResult | undefined, from: string, version: string): { outcome: ServerUpdateOutcome; reason?: ServerUpdateReason } {
  if (result === "updated") return { outcome: from === version ? "unchanged" : "updated" };
  if (result === "rolled-back" || result === "rollback-failed") return { outcome: result };
  return { outcome: "not-changed", reason: result ?? "failed" };
}

/** The run limit of the host's runner; the longer one when the runner does not say which it is. */
export const runLimitOf = (runner: HostRunner | null): number => (runner?.layout === "service" ? RUN_LIMIT_MS.service : RUN_LIMIT_MS.docker);

/** A record that an owner close made for a run the host still reported as running, with no request of this server: only
 * such a record has the time of its run and no id. Its baseline is that run. */
const ofHostRun = (pending: PendingUpdate): boolean => !pending.id && pending.takenAt !== undefined;

/** The name of an update in the activity log: the id of its request, or the host's run when it has none. */
const activityId = (pending: PendingUpdate): string => pending.id ?? `host-run-${pending.baseline}-${Math.floor((pending.takenAt ?? pending.at) / 1000)}`;

/** Whether a report is of this request's run. A request saved with no id, which no report can name, has one proof: a run
 * after its baseline. A record of a host run also ends on the report of that run itself. */
const reportsOn = (pending: PendingUpdate, last: HostRun): boolean =>
  pending.id ? last.op === pending.id : last.run > pending.baseline || (ofHostRun(pending) && last.run === pending.baseline);

/** How a request ended, or null while it is open. Only a terminal report of this request's run ends it as the host's
 * outcome: a report of another run, an older one, or one without an id is ignored. `waiting`: its request file is still
 * there, so the host has not taken it, whatever run it reports. */
export function endOf(pending: PendingUpdate, last: HostRun | null, waiting: boolean, version: string, receipt: HostReceipt | null = null): Omit<UpdateEnd, "at"> | null {
  if (pending.id && receipt && receipt.op === pending.id && receipt.state === "rejected") return { by: "rejected", to: version, outcome: "not-changed", reason: "refused" };
  if (waiting || !last || last.state !== "done" || !reportsOn(pending, last)) return null;
  // A later run says that the host is free again, not how the run of this record ended.
  // A run that ended as busy says the opposite: another update held the lock.
  if (ofHostRun(pending) && last.run !== pending.baseline) return last.result === "busy" ? null : { by: "host", to: version, outcome: "unconfirmed" };
  return {
    by: "host", to: version, ...(last.version ? { target: last.version } : {}), ...(last.detail ? { detail: last.detail } : {}),
    ...outcomeOf(last.result, pending.from, version),
    ...storageResult(last),
  };
}

/** Whether a request the host took can't be confirmed by waiting any more: no report of this request's id came, and the
 * host's service manager has stopped any run it started (RUN_LIMIT_MS), counted from the report that this request's run
 * began, or else from the time the request file was found gone. A request with no id has no run start of its own to count
 * from, so it is uncertain until a run after its baseline ends it. */
export function uncertainOf(pending: PendingUpdate, last: HostRun | null, waiting: boolean, limitMs: number, now: number): boolean {
  if (waiting) return false;
  if (!pending.id) return true;
  const mine = last && last.op === pending.id ? last : null;
  const since = mine ? mine.at : pending.takenAt ?? now;
  return now - since > limitMs;
}

/** The last request and how it went: its end once decided, shown for an hour; before that, asked or taken. */
export function runOf(pending: PendingUpdate | null, waiting: boolean, now: number): ServerUpdateRun | undefined {
  if (!pending) return undefined;
  const base = { from: pending.from, at: pending.at, ...(pending.id ? { id: pending.id } : {}) };
  const end = pending.ended;
  if (!end) return { ...base, outcome: pending.uncertain ? "uncertain" : waiting ? "requested" : "running" };
  if (now - end.at > SHOWN_FOR_MS) return undefined;
  return {
    ...base, outcome: end.outcome, ...(end.reason ? { reason: end.reason } : {}), ...(end.to ? { to: end.to } : {}),
    ...storageResult(end),
    ...(end.target ? { target: end.target } : {}), ...(end.detail ? { detail: end.detail } : {}),
    ...(end.outcome === "unconfirmed" && end.by !== "owner" ? { unreported: true as const } : {}),
  };
}

const SERVICE_COMMAND = "sudo seira-service-update --now";

const RELEASE_VERSION = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;

/** The one command that puts the host runner of an npm service in place, from the script of this server's own version. Only a release version X.Y.Z enters the command, because root runs it on the host. */
export function serviceRunnerSetup(version: string): string | undefined {
  if (!RELEASE_VERSION.test(version)) return undefined;
  return `curl -fsSL https://raw.githubusercontent.com/seira-bot/seira/v${version}/deploy/service-update-runner.sh -o service-update-runner.sh && sudo bash service-update-runner.sh --install`;
}

function availableBackup(facts: HostFacts, run: ServerUpdateRun, version: string, latest: string | undefined, now: number): ServerUpdateBackup | undefined {
  const { runner, last } = facts;
  if (!facts.writable || !runner?.cleanup || !runner.ops || runner.held || !runner.release || runner.layout === "service") return;
  if (run.outcome !== "not-changed" || run.reason !== "no-room" || run.storageError || run.backupRemoved || !run.space) return;
  if (!run.id || run.from !== version || !latest || run.target !== latest) return;
  if (last?.state !== "done" || last.result !== "no-room" || last.op !== run.id || last.version !== latest) return;
  if (last.at > now || now - last.at >= OFFER_LIMIT_MS || last.at < Math.floor(run.at / 1000) * 1000) return;
  if (last.space?.neededMiB !== run.space.neededMiB || last.space.freeMiB !== run.space.freeMiB) return;
  return last.offer;
}

/** The command that installs the button of a Docker install, or sets it up again with the feed and the trust it has.
 * Before it changes a file, update.sh --take-scripts stops it while an update is unfinished, and finishes the refresh
 * that an update left due. It keeps the folder's scripts when their runner knows --keep-settings, so a server moved to
 * an older release keeps the newer ones. With an earlier runner, a checkout first takes the current ones with git pull,
 * and the installer's folder takes update.sh and update-runner.sh of this server's own version, replacing neither when
 * that runner cannot keep the settings. Only a release version X.Y.Z enters the command, because root runs it on the host. */
export function dockerRunnerSetup(dir: string, layout: HostRunner["layout"], version: string): string {
  const install = "sudo ./update-runner.sh --install --keep-settings";
  const current = "grep -q -- --keep-settings update-runner.sh";
  if (layout !== "installer") return `cd ${dir} && (${current} || git pull) && sudo ./update.sh --take-scripts && ${install}`;
  const settled = "if grep -qF -- '--take-scripts)' update.sh; then sudo ./update.sh --take-scripts; fi";
  if (!RELEASE_VERSION.test(version)) return `cd ${dir} && ${settled} && ${install}`;
  const at = `https://raw.githubusercontent.com/seira-bot/seira/v${version}/deploy`;
  const take = `sudo curl -fsSLo update.sh.new ${at}/update.sh && sudo curl -fsSLo update-runner.sh.new ${at}/update-runner.sh`
    + " && grep -q -- --keep-settings update-runner.sh.new && sudo bash update.sh.new --take-scripts"
    + " && sudo chmod 755 update.sh.new update-runner.sh.new && sudo mv update.sh.new update.sh && sudo mv update-runner.sh.new update-runner.sh";
  return `cd ${dir} && ${settled} && (${current} || (${take})) && ${install}`;
}

export function serverUpdateStatus(input: {
  install: InstallKind;
  check: UpdateCheck | null;
  facts: HostFacts;
  pending: PendingUpdate | null;
  run?: ServerUpdateRun;
  version: string;
  activeTurns: number;
  now: number;
  /** The update check follows the stable channel, as update.sh does; with SEIRA_UPDATE_CHANNEL=newest it does not. */
  followsStable?: boolean;
  /** This server process runs as a systemd service. */
  service?: boolean;
}): ServerUpdateStatus {
  const { install, check, facts, pending, run, version, now } = input;
  const base = { current: version, available: check?.available === true, ...(check?.latest ? { latest: check.latest } : {}), activeTurns: input.activeTurns };
  if (install === "desktop" || install === "managed") return { ...base, mode: "none" };
  const runner = facts.writable && facts.runner && (install === "docker" ? facts.runner.layout !== "service" : install === "npm" && facts.runner.layout === "service") ? facts.runner : null;
  const service = runner?.layout === "service";
  const retryAt = pending && pending.ended?.by !== "unsent" && pending.ended?.by !== "rejected" && now - pending.at < REQUEST_GAP_MS ? pending.at + REQUEST_GAP_MS : undefined;
  const extra = { ...(run ? { run } : {}), ...(retryAt ? { retryAt } : {}) };
  if (runner && !runner.release) {
    return { ...base, ...extra, mode: "command", why: "unreleased", command: service ? SERVICE_COMMAND : `cd ${runner.dir} && sudo ./update.sh` };
  }
  if (runner && !runner.ops) {
    const own = service ? { command: SERVICE_COMMAND, ...(serviceRunnerSetup(version) ? { setup: serviceRunnerSetup(version) } : {}) } : { command: `cd ${runner.dir} && sudo ./update.sh`, setup: dockerRunnerSetup(runner.dir, runner.layout, version) };
    return { ...base, ...extra, mode: "command", ...own, why: "old-runner" };
  }
  if (runner && input.followsStable !== false) {
    const serviceSetup = service ? serviceRunnerSetup(version) : undefined;
    const own = service
      ? {
        command: SERVICE_COMMAND, rollback: "sudo seira-service-update --rollback", logs: `sudo journalctl -u ${runner.unit ?? "seira"} -n 50 --no-pager`,
        ...(serviceSetup ? { setup: serviceSetup } : {}),
      }
      : {
        command: `cd ${runner.dir} && sudo ./update.sh`, rollback: `cd ${runner.dir} && sudo ./update.sh --rollback`,
        logs: `cd ${runner.dir} && sudo docker compose logs --tail 50 seira`, setup: dockerRunnerSetup(runner.dir, runner.layout, version),
      };
    if (run?.space && base.available && pending?.ended?.by === "host" && pending.id === run.id) {
      const backup = availableBackup(facts, run, version, base.latest, now);
      if (backup) extra.run = { ...run, space: { ...run.space, backup } };
    }
    return { ...base, ...own, ...extra, layout: service ? "service" : "docker", mode: runner.held ? "held" : "button" };
  }
  const command = check?.command ?? updateCommand(install)?.command;
  const setupCommand = install === "npm" && input.service === true && !facts.runner ? serviceRunnerSetup(version) : undefined;
  return { ...base, ...extra, mode: "command", ...(command ? { command } : {}), ...(setupCommand ? { setup: setupCommand, why: "no-runner" as const } : {}) };
}

export interface ServerUpdater {
  status(): Promise<ServerUpdateStatus>;
  /** One request, made for `actor`: the HTTP status to answer and its body. */
  request(actor: AdminActor, body?: ServerUpdateRequest): Promise<{ status: number; body: Record<string, unknown> }>;
  /** Whether an update is not over: one asked from here whose end is not proven, or a host run in progress. A state that
   * can't be read counts as not over. */
  updating(): Promise<boolean>;
  /** The same answer, for new bot turns, which wait while it is true. It never throws: a state that can't be read holds turns. */
  handoff(): boolean;
  /** The update that holds new bot turns now, and since when. Null when none does. `since` is null when the state can't be
   * read, which holds turns too. */
  holding(): { id: string; since: number | null } | null;
}

/** Whether a file, or a link, is there. Throws when that can't be told. */
function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** Takes the request file back with one rename, so that either the host or this server has it, never both: the runner
 * claims the file with a rename too, and exactly one of the two renames finds it. True only when this rename succeeded;
 * false when the file is gone, which means the runner claimed it. With `id`, the file is kept in `withdrawn/` as evidence. */
export function withdrawRequest(requestFile: string, id?: string): boolean {
  const folder = join(requestFile, "..");
  let aside = `${requestFile}.withdrawn-${randomUUID()}`;
  if (id && OPERATION_ID.test(id)) {
    mkdirSync(join(folder, "withdrawn"), { recursive: true, mode: 0o700 });
    aside = join(folder, "withdrawn", id);
  }
  try {
    renameSync(requestFile, aside);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (!id) rmSync(aside, { force: true, recursive: true });
  rmSync(join(folder, "fresh"), { force: true, recursive: true });
  return true;
}

export function createServerUpdater(options: {
  dir: string | undefined;
  dataDir: string;
  install: InstallKind;
  version: string;
  check(): Promise<UpdateCheck>;
  activeTurns(): number;
  followsStable?: boolean;
  service?: boolean;
  now?: () => number;
  /** How long an owner close waits for the runner's answer to its probe. */
  probeWaitMs?: number;
  lifecycle: Pick<ServerLifecycle, "hold" | "exclusive"> & Partial<Pick<ServerLifecycle, "recoveryHold">>;
}): ServerUpdater {
  const { lifecycle } = options;
  const now = options.now ?? Date.now;
  const requestFile = options.dir ? join(options.dir, "request", "request") : null;
  /** While a close is written no other end is decided, so the row and the record always name the same end. */
  let closing = false;

  const rowFor = (pending: PendingUpdate & { id: string; actor: AdminActor }, action: string, to: string | undefined, after?: Record<string, unknown>) => ({
    category: "config" as const, action, target: { kind: "server", id: pending.id, name: `${pending.from} → ${to ?? "?"}` }, actor: pending.actor,
    ...(pending.cleanupRequested ? { after: { cleanupRequested: true, ...after } } : after ? { after } : {}),
  });
  const unconfirmedRow = (pending: PendingUpdate, actor: AdminActor, after: Record<string, unknown>) => ({
    category: "config" as const, action: UNCONFIRMED_ACTION, target: { kind: "server", id: activityId(pending), name: `${pending.from} → ?` }, actor,
    after: { outcome: "unconfirmed", ...(pending.id ? {} : { hostRun: pending.baseline }), ...after },
  });
  const save = (pending: PendingUpdate): PendingUpdate => {
    writePending(options.dataDir, pending);
    return pending;
  };

  /** Each step is written to the request file before it counts: when the host took the request, then how it ended, or that
   * it can't be confirmed. A storage error throws: the request stays open, and so does the hold. */
  function decideEnd(pending: PendingUpdate): PendingUpdate {
    // The run is read before the request file: the runner writes a run only after it removed the file it took.
    const last = readHostRunStrictly(options.dir);
    const receipt = readHostReceiptStrictly(options.dir);
    const limit = runLimitOf(readHostFacts(options.dir).runner);
    // A file in the request slot that names the probe's id is the probe, never this update's request.
    const slotId = () => (requestFile === null ? undefined : readText(requestFile)?.split("\n")[0]);
    const probing = pending.probe !== undefined && slotId() === pending.probe.id;
    // Once the request file was found gone, only a file with this request's id is this request. A status that is read before
    // the file is written finds it gone too.
    const inSlot = () => requestFile !== null && !probing && present(requestFile) && (pending.takenAt === undefined || (pending.id !== undefined && slotId() === pending.id));
    const waiting = inSlot();
    let current = pending;
    // A run the host reports while the request file is still there took another request: the request's run comes after it.
    if (waiting && last && last.run > current.baseline) current = save({ ...current, baseline: last.run });
    if (!waiting && current.id && current.takenAt === undefined) current = save({ ...current, takenAt: now() });
    const end = endOf(current, last, waiting, options.version, receipt);
    if (end) return save({ ...current, ended: { at: now(), ...end } });
    if (waiting && now() - current.at >= START_WAIT_MS) {
      if (withdrawRequest(requestFile!, current.id)) return save({ ...current, ended: { at: now(), by: "withdrawn", outcome: "not-started" } });
      if (current.id) current = save({ ...current, takenAt: now() });
    }
    if (!current.uncertain && uncertainOf(current, last, inSlot(), limit, now())) current = save({ ...current, uncertain: { at: now() } });
    return current;
  }

  /** Moves the open request on, then writes both of its activity rows, each unless the log has it from before a crash, and
   * marks the request file. False when a step could not be read or written: the request stays open or unrecorded. */
  async function refreshNow(): Promise<boolean> {
    if (closing) return true;
    let pending: PendingUpdate | null;
    try {
      pending = readPendingStrictly(options.dataDir);
      if (pending && !pending.ended) pending = decideEnd(pending);
    } catch {
      watch();
      return false;
    }
    if (!pending?.ended || pending.recorded) {
      if (pending && !pending.ended) watch();
      return true;
    }
    const end = pending.ended;
    try {
      if (ofHostRun(pending) && end.outcome === "unconfirmed" && !adminActionRecordedStrictly(options.dataDir, activityId(pending), [UNCONFIRMED_ACTION])) {
        await recordAdminAction(options.dataDir, unconfirmedRow(pending, pending.actor ?? { kind: "loopback" }, { ended: end.by }));
      }
      if (pending.id && pending.actor) {
        const owned = { ...pending, id: pending.id, actor: pending.actor };
        const to = end.target ?? end.to;
        if (!adminActionRecordedStrictly(options.dataDir, owned.id, [REQUEST_ACTION])) await recordAdminAction(options.dataDir, rowFor(owned, REQUEST_ACTION, to));
        if (!adminActionRecordedStrictly(options.dataDir, owned.id, [DONE_ACTION, FAILED_ACTION, UNCONFIRMED_ACTION])) {
          const done = end.outcome === "updated" || end.outcome === "unchanged";
          const action = end.outcome === "unconfirmed" ? UNCONFIRMED_ACTION : done ? DONE_ACTION : FAILED_ACTION;
          const after = {
            outcome: end.outcome, ...(end.reason ? { reason: end.reason } : {}), ended: end.by,
            ...(end.backupRemoved ? { backupRemoved: true } : {}),
            ...(end.storageError ? { storageError: end.storageError } : {}),
          };
          await recordAdminAction(options.dataDir, { ...rowFor(owned, action, to, after), ...(end.by === "owner" && end.resolver ? { actor: end.resolver } : {}) });
        }
      }
      save({ ...pending, recorded: true });
      return true;
    } catch {
      watch();
      return false;
    }
  }
  let recording: Promise<boolean> | null = null;
  function recordEnd(): Promise<boolean> {
    recording ??= refreshNow().finally(() => {
      recording = null;
    });
    return recording;
  }
  let timer: ReturnType<typeof setInterval> | null = null;
  /** Looks at an open or unrecorded request again on a timer until it is ended and recorded, so no one has to ask. */
  function watch(): void {
    if (timer) return;
    timer = setInterval(() => {
      void recordEnd().then(async (ok) => {
        if (ok && reachedTarget(readPending(options.dataDir))) await lifecycle.exclusive(confirmIdle);
        const pending = readPending(options.dataDir);
        if (ok && (!pending || (pending.ended && pending.recorded)) && timer) {
          clearInterval(timer);
          timer = null;
        }
      }).catch(() => {});
    }, REFRESH_MS);
    timer.unref?.();
  }
  void recordEnd();

  async function status(): Promise<ServerUpdateStatus> {
    await recordEnd();
    const check = await options.check().catch(() => null);
    const facts = readHostFacts(options.dir);
    const pending = readPending(options.dataDir);
    let waiting = false;
    try {
      waiting = requestFile !== null && present(requestFile);
    } catch {}
    let run = runOf(pending, waiting, now());
    if (!pending || pending.ended) {
      try {
        const running = hostRunning();
        if (running?.stale) run = { from: options.version, at: running.at, outcome: "uncertain" };
      } catch {}
    }
    return serverUpdateStatus({
      install: options.install, check, facts, pending, run, version: options.version, activeTurns: options.activeTurns(), now: now(),
      followsStable: options.followsStable, service: options.service,
    });
  }

  /** A run the host reports as running, whatever its age. Elapsed time never proves the host is idle: `stale` marks a report
   * older than the limit of its runner, which keeps the hold but shows the update as unconfirmed. Only a newer report, or
   * the owner's close after a live "idle" answer written after that report, lets it go. Null when no such run is open. */
  function hostRunning(): { stale: boolean; at: number; run: number } | null {
    const last = readHostRunStrictly(options.dir);
    if (last?.state !== "running") return null;
    if (now() - last.at <= runLimitOf(readHostFacts(options.dir).runner)) return { stale: false, at: last.at, run: last.run };
    const closed = readPendingStrictly(options.dataDir)?.ended;
    // Every unconfirmed end has a proof, from after it began, that the host is idle.
    return closed?.outcome === "unconfirmed" && closed.at > last.at ? null : { stale: true, at: last.at, run: last.run };
  }

  /** A request of this server that is open, or whose end is not in the activity log yet. */
  const unsettled = (pending: PendingUpdate | null): boolean => pending !== null && (!pending.ended || !pending.recorded);

  /** An update that is not over. A state that can't be read or that is invalid counts as an update that is not over, and so
   * does a request of this server whose end is not proven or not recorded: only a proven end, or a host that is known idle,
   * lets go. */
  async function updating(): Promise<boolean> {
    try {
      return unsettled(readPendingStrictly(options.dataDir)) || hostRunning() !== null;
    } catch {
      return true;
    }
  }

  function handoff(): boolean {
    try {
      return unsettled(readPendingStrictly(options.dataDir)) || hostRunning() !== null;
    } catch {
      return true;
    }
  }

  function holding(): { id: string; since: number | null } | null {
    try {
      const pending = readPendingStrictly(options.dataDir);
      if (pending && unsettled(pending)) return { id: activityId(pending), since: ofHostRun(pending) ? pending.takenAt! : pending.at };
      const running = hostRunning();
      return running ? { id: activityId({ at: running.at, baseline: running.run, from: options.version }), since: running.at } : null;
    } catch {
      return { id: "unreadable", since: null };
    }
  }

  async function request(actor: AdminActor, body: ServerUpdateRequest): Promise<{ status: number; body: Record<string, unknown> }> {
    const { cleanup } = body;
    if (cleanup !== undefined) {
      if (actor.kind !== "session") return { status: 403, body: { error: "Only a signed-in admin can remove a backup.", code: "admin_only" } };
      if (body.resolve || !BACKUP_OFFER.test(cleanup) || (body.id !== undefined && (!OPERATION_ID.test(body.id) || body.id.length > CLEANUP_ID_LIMIT))) {
        return { status: 400, body: { error: "Invalid backup request." } };
      }
    }
    const current = await status();
    const changed = () => ({ status: 409, body: { error: "The backup offer changed. Check for updates again.", code: "backup-changed", status: current } });
    if (cleanup && current.run?.space?.backup?.token !== cleanup) return changed();
    if (current.mode !== "button" || !requestFile) {
      return { status: 409, body: { error: "This server can't be updated from the app.", code: "unavailable", status: current } };
    }
    if (current.run?.outcome === "uncertain") {
      return { status: 409, body: { error: "The last update is not confirmed. Check the server, then close it.", code: "uncertain", status: current } };
    }
    if (current.run?.outcome === "requested" || current.run?.outcome === "running") {
      return { status: 409, body: { error: "This server is already updating.", code: "running", status: current } };
    }
    if (!current.available) return { status: 409, body: { error: "This server is up to date.", code: "up-to-date", status: current } };
    if (current.retryAt && !cleanup) return { status: 429, body: { error: "Wait a few minutes before you ask again.", code: "too-soon", status: current } };
    const held = await lifecycle.hold();
    if (held) return { status: 409, body: { error: LIFECYCLE_HOLD_TEXT[held], code: held, status: current } };
    if (!(await recordEnd())) {
      return { status: 500, body: { error: "The last update could not be written to the activity log. Try again in a moment.", code: "unrecorded", status: current } };
    }
    // Checked with no await before the request file is written: from then on handoff() holds new turns.
    const turns = turnCount(options.activeTurns);
    if (turns === null) return { status: 409, body: { error: LIFECYCLE_HOLD_TEXT.unknown, code: "unknown", status: current } };
    if (turns > 0 && body.interrupt !== true) {
      return { status: 409, body: { error: "A bot is still working. An update stops its current step.", code: "working", status: current } };
    }
    const facts = readHostFacts(options.dir);
    if (cleanup && (!current.run || availableBackup(facts, current.run, options.version, current.latest, now())?.token !== cleanup)) return changed();
    const { last } = facts;
    const pending: PendingUpdate & { id: string; actor: AdminActor } = {
      at: now(), baseline: last?.run ?? 0, from: options.version, id: body.id ?? randomUUID(), actor,
      ...(current.latest ? { target: current.latest } : {}),
      ...(cleanup ? { cleanupRequested: true } : {}),
    };
    try {
      if (adminActionRecordedStrictly(options.dataDir, pending.id, [REQUEST_ACTION])) {
        return { status: 409, body: { error: "That request was made before. Try again.", code: "id-used", status: current } };
      }
    } catch {
      return { status: 409, body: { error: LIFECYCLE_HOLD_TEXT.unknown, code: "unknown", status: current } };
    }
    try {
      writePending(options.dataDir, pending);
      await recordAdminAction(options.dataDir, rowFor(pending, REQUEST_ACTION, current.latest));
    } catch {
      rmSync(join(options.dataDir, PENDING_FILE), { force: true });
      return { status: 500, body: { error: "The update could not be asked for: this server can't write to its data folder.", code: "unwritable", status: current } };
    }
    try {
      // The host's last answer named an older stable version than this server's own check: it is checked, not reused.
      if (last?.result === "updated" && last.version && current.latest && isNewerVersion(current.latest, last.version)) {
        writeFileSync(join(options.dir!, "request", "fresh"), "", { mode: 0o600 });
      }
      rmSync(requestFile, { force: true, recursive: true });
      const requestText = cleanup ? `${pending.id}\ncleanup=${cleanup}\n` : `${pending.id}\n`;
      writeFileSync(requestFile, requestText, { mode: 0o600, flag: "wx" });
    } catch {
      // No receipt, no end: the runner takes the request file and removes it, so a file that is gone, or one that was
      // half written, may have been accepted. The request stays open and uncertain, and holds new bot turns, until the
      // runner's receipt or report for this id comes, or an admin closes it after the host said it is idle.
      try {
        rmSync(requestFile, { force: true, recursive: true });
      } catch {}
      try {
        writePending(options.dataDir, { ...pending, uncertain: { at: now() } });
      } catch {}
      return { status: 500, body: { error: "The update could not be asked for: this server can't write its request.", code: "unwritable", status: await status() } };
    }
    return { status: 202, body: { status: await status(), request: pending.id } };
  }

  const NOT_IDLE = "The server has not confirmed that the update stopped. Check it, then try again.";
  const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
  /** An answer of the runner that says "idle" for this probe and is newer than the probe. Throws when the receipt can't be read. */
  function probeAnswered(probe: { id: string; at: number }): boolean {
    const receipt = readHostReceiptStrictly(options.dir);
    return receipt !== null && receipt.kind === "probe" && receipt.state === "idle" && receipt.op === probe.id && receipt.at >= Math.floor(probe.at / 1000) * 1000;
  }

  /** Asks the runner whether anything runs now. The old probe, if it is still unclaimed, is taken back first; then a new
   * one goes out through the same hand-off. Null when the request slot is not free. */
  function sendProbe(pending: PendingUpdate, slot: string): PendingUpdate | null {
    if (pending.probe && present(slot)) withdrawRequest(slot, pending.probe.id);
    if (present(slot)) return null;
    const probe = { id: randomUUID(), at: now() };
    const asked = save({ ...pending, probe });
    // Written whole or not at all: the runner reads a cut-off probe as a request for an update.
    writeFileAtomic(slot, `${probe.id}\nprobe\n`, { mode: 0o600 });
    return asked;
  }

  /** Ends an update as unconfirmed, after an idle answer to `probe`. The activity row goes first: without it the close
   * fails and the hold stays. Null when it is closed. */
  async function closeUnconfirmed(pending: PendingUpdate, probe: { id: string; at: number }, close: { by: "owner" | "host"; actor: AdminActor }): Promise<"unrecorded" | "unwritable" | null> {
    try {
      if (readPendingStrictly(options.dataDir)?.ended) return null;
      const idle = readHostReceiptStrictly(options.dir);
      if (!adminActionRecordedStrictly(options.dataDir, activityId(pending), [UNCONFIRMED_ACTION])) {
        await recordAdminAction(options.dataDir, unconfirmedRow(pending, close.actor, {
          ended: close.by, probe: probe.id,
          idle: { at: idle?.at, ...(idle?.last ? { last: idle.last } : {}), ...(idle?.outcome ? { outcome: idle.outcome } : {}) },
        }));
      }
    } catch {
      return "unrecorded";
    }
    try {
      const done: PendingUpdate = { ...pending };
      delete done.probe;
      save({ ...done, ended: { at: now(), by: close.by, outcome: "unconfirmed", ...(close.by === "owner" ? { resolver: close.actor } : { to: options.version }) } });
      return null;
    } catch {
      return "unwritable";
    }
  }

  async function closeAlone(...close: Parameters<typeof closeUnconfirmed>): ReturnType<typeof closeUnconfirmed> {
    closing = true;
    try {
      return await closeUnconfirmed(...close);
    } finally {
      closing = false;
    }
  }

  /** An update that stayed uncertain for CONFIRM_AFTER_MS while this server runs the version it asked for. */
  const reachedTarget = (pending: PendingUpdate | null): pending is PendingUpdate & { id: string; actor: AdminActor } =>
    Boolean(pending && !pending.ended && pending.id && pending.actor && pending.uncertain && now() - pending.uncertain.at > CONFIRM_AFTER_MS
      && pending.target === options.version && pending.from !== options.version);

  /** Ends such an update as unconfirmed, on the same proof as an owner close: an idle answer to this server's own probe.
   * While an update runs the runner gives none, so the hold stays; the question goes out again after CONFIRM_GAP_MS. */
  async function confirmIdle(): Promise<void> {
    if ((await lifecycle.recoveryHold?.()) != null) return;
    const pending = readPendingStrictly(options.dataDir);
    if (!requestFile || !reachedTarget(pending) || !readHostFacts(options.dir).runner?.probe) return;
    const last = readHostRunStrictly(options.dir);
    // A run that began after the question may have begun after the answer too.
    const newer = pending.probe && last?.state === "running" && last.at >= Math.floor(pending.probe.at / 1000) * 1000;
    const age = pending.probe ? now() - pending.probe.at : Infinity;
    if (pending.probe && !newer && age < PROBE_LIMIT_MS && probeAnswered(pending.probe)) {
      if ((await closeAlone(pending, pending.probe, { by: "host", actor: pending.actor })) === null) await recordEnd();
    } else if (age >= CONFIRM_GAP_MS) sendProbe(pending, requestFile);
  }

  /** An admin closes an update whose outcome stayed uncertain. It is recorded as unconfirmed, never as a success. It needs a
   * live answer: this server asks the runner, with a probe request through the same hand-off, whether anything runs now,
   * and closes only on an "idle" answer to its own probe, written after the probe. No answer, an old runner, or a runner
   * that is busy: the close is refused and the hold stays. */
  async function resolve(actor: AdminActor): Promise<{ status: number; body: Record<string, unknown> }> {
    let pending: PendingUpdate | null;
    try {
      pending = readPendingStrictly(options.dataDir);
    } catch {
      return { status: 409, body: { error: LIFECYCLE_HOLD_TEXT.unknown, code: "unknown", status: await status() } };
    }
    if (!pending || pending.ended || !pending.uncertain) {
      // A run that the host still reports as running, with no open request of this server, is closed the same way.
      let stale: { at: number; run: number } | null = null;
      try {
        const running = hostRunning();
        stale = running?.stale ? running : null;
      } catch {
        return { status: 409, body: { error: LIFECYCLE_HOLD_TEXT.unknown, code: "unknown", status: await status() } };
      }
      if (!stale) return { status: 409, body: { error: "There is no unconfirmed update to close.", code: "not-uncertain", status: await status() } };
      if (!(await recordEnd())) {
        return { status: 500, body: { error: "The last update could not be written to the activity log. Try again in a moment.", code: "unrecorded", status: await status() } };
      }
      try {
        pending = save({ at: now(), baseline: stale.run, from: options.version, actor, takenAt: stale.at, uncertain: { at: now() } });
      } catch {
        return { status: 500, body: { error: "The update could not be closed. Try again in a moment.", code: "unwritable", status: await status() } };
      }
    }
    if ((await lifecycle.recoveryHold?.()) != null) return { status: 409, body: { error: LIFECYCLE_HOLD_TEXT.unknown, code: "unknown", status: await status() } };
    const refuse = async (code: "not-idle" | "unknown") => ({ status: 409, body: { error: code === "unknown" ? LIFECYCLE_HOLD_TEXT.unknown : NOT_IDLE, code, status: await status() } });
    let probe = pending.probe;
    try {
      const runner = readHostFacts(options.dir).runner;
      if (!requestFile || !runner?.probe) return await refuse("not-idle");
      const fresh = probe !== undefined && now() - probe.at < PROBE_LIMIT_MS;
      if (!fresh) {
        const asked = sendProbe(pending, requestFile);
        if (!asked) return await refuse("not-idle");
        pending = asked;
        probe = asked.probe;
      }
      const polls = Math.ceil((options.probeWaitMs ?? 15_000) / 250);
      for (let poll = 0; !probeAnswered(probe!); poll++) {
        if (poll >= polls) return await refuse("not-idle");
        await sleep(250);
      }
    } catch {
      return await refuse("unknown");
    }
    const failed = await closeAlone(pending, probe!, { by: "owner", actor });
    if (failed === "unrecorded") {
      return { status: 500, body: { error: "The update could not be closed: it could not be written to the activity log. Try again in a moment.", code: "unrecorded", status: await status() } };
    }
    if (failed) return { status: 500, body: { error: "The update could not be closed. Try again in a moment.", code: "unwritable", status: await status() } };
    return { status: 200, body: { status: await status() } };
  }

  return {
    status,
    updating,
    handoff,
    holding,
    request: (actor, body = {}) => lifecycle.exclusive(() => (body.resolve === true && body.cleanup === undefined ? resolve(actor) : request(actor, body))),
  };
}
