// The server's half of the Update server button. A server in a container cannot replace its own image, so it only leaves
// a file in the request folder its host gave it; root's deploy/update-runner.sh on the host sees the file, runs update.sh
// as an owner would (an npm service does the same through deploy/service-update-runner.sh) and writes how that ended into the status folder, which this container sees read-only.
//
// SECURITY: the runner never reads the request file. Whatever is written here, the host runs root's copy of `update.sh`
// with no argument but the install's folder: the stable version, only when the running image's own label is older, a
// copy of the data first, a rollback when the new version is not healthy. No version, image, URL, flag or path from a
// client or from this server reaches the host. The route is an admin's only, but the folder is the server's user's:
// until the bots' sandbox is on for self-hosted servers, a bot can leave the same file, and gets that same update.
import { randomUUID } from "node:crypto";
import { accessSync, constants, readFileSync, rmSync, writeFileSync } from "node:fs";
import { ensurePrivateDir } from "./data-dir.ts";
import { join } from "node:path";

import type { ServerUpdateOutcome, ServerUpdateReason, ServerUpdateRequest, ServerUpdateRun, ServerUpdateStatus } from "../shared/server-update.ts";
import { adminActionRecorded, recordAdminAction, type AdminActor } from "./admin-activity.ts";
import { writeFileDurably } from "./atomic.ts";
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
/** A request the host has not taken by then is reported as never started, and may be made again. */
export const START_WAIT_MS = 2 * 60_000;
/** A run the host says is still going after this long was cut off (a reboot, a kill). */
const RUNNING_FOR_MS = 2 * 60 * 60_000;
/** How long the outcome of the last request is shown. */
const SHOWN_FOR_MS = 60 * 60_000;
/** An update asked for here holds new bot turns for at most this long, so a host run that never reports its end does not
 * keep the bots stopped. */
export const UPDATE_HANDOFF_MS = 15 * 60_000;
const REQUEST_ACTION = "update.server";
const DONE_ACTION = "update.server-done";
const FAILED_ACTION = "update.server-failed";
const PENDING_FILE = "server-update.json";

const REASONS: readonly ServerUpdateReason[] = ["busy", "refused", "older", "held", "too-soon", "no-updater", "failed", "not-retried", "stale", "unreleased", "unsafe", "no-room"];
export type HostResult = "updated" | "rolled-back" | "rollback-failed" | ServerUpdateReason;
const RESULTS: readonly HostResult[] = ["updated", "rolled-back", "rollback-failed", ...REASONS];

/** `release`: the running image is labelled with a released version (false for a build of main); true too while no container has run yet (`unknown`). */
export interface HostRunner { layout: "installer" | "compose" | "service"; dir: string; held: boolean; release: boolean; unit?: string }
export interface HostRun { run: number; state: "running" | "done"; result?: HostResult; at: number; version?: string; detail?: string }
export interface HostFacts {
  runner: HostRunner | null;
  /** This server can leave a file in the request folder. */
  writable: boolean;
  last: HostRun | null;
}

/** What this server asked for, kept in its data folder so the answer is known after the restart. */
export interface PendingUpdate {
  at: number;
  /** The runner's run number when it was asked: a higher one is this request's. */
  baseline: number;
  from: string;
  id?: string;
  actor?: AdminActor;
  /** The host's request file could not be written: nothing ran. */
  unsent?: true;
  /** Both activity rows of this request, the request and how it ended, are on disk. */
  recorded?: true;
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
    layout, dir, held: f.get("held") === "yes", release: f.get("release") !== "no",
    ...(layout === "service" ? { unit: unit && /^[A-Za-z0-9@._-]{1,64}$/.test(unit) ? unit : "seira" } : {}),
  };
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
  return {
    run, state, at: at * 1000, ...(state === "done" ? { result } : {}), ...(version && /^\d+\.\d+\.\d+$/.test(version) ? { version } : {}),
    ...(detail && /^\/[A-Za-z0-9/._-]{0,200} [A-Za-z0-9._-]{1,64}:[A-Za-z0-9._-]{1,64} [0-7]{3,4}$/.test(detail) ? { detail } : {}),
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

function pendingFrom(text: string): PendingUpdate | null {
  const raw = JSON.parse(text) as Partial<PendingUpdate> | null;
  if (!raw || typeof raw.at !== "number" || typeof raw.baseline !== "number" || typeof raw.from !== "string") return null;
  return {
    at: raw.at, baseline: raw.baseline, from: raw.from,
    ...(typeof raw.id === "string" ? { id: raw.id } : {}),
    ...(raw.actor && typeof raw.actor === "object" ? { actor: raw.actor } : {}),
    ...(raw.unsent === true ? { unsent: true as const } : {}),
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

/** The last request and how it went, from what this server asked and what the host wrote since. An outcome older than
 * `shownFor` is not shown. */
export function runOf(pending: PendingUpdate | null, last: HostRun | null, version: string, now: number, shownFor = SHOWN_FOR_MS): ServerUpdateRun | undefined {
  if (!pending) return undefined;
  const base = { from: pending.from, at: pending.at, ...(pending.id ? { id: pending.id } : {}) };
  if (pending.unsent) return now - pending.at > shownFor ? undefined : { ...base, outcome: "not-changed", reason: "failed" };
  if (last && last.run > pending.baseline) {
    if (last.state === "running") {
      return now - last.at < RUNNING_FOR_MS ? { ...base, outcome: "running" } : { ...base, outcome: "not-changed", reason: "failed" };
    }
    if (now - last.at > shownFor) return undefined;
    return { ...base, to: version, ...(last.version ? { target: last.version } : {}), ...(last.detail ? { detail: last.detail } : {}), ...outcomeOf(last.result, pending.from, version) };
  }
  if (now - pending.at < START_WAIT_MS) return { ...base, outcome: "requested" };
  if (now - pending.at > shownFor) return undefined;
  return { ...base, outcome: "not-started" };
}

const SERVICE_COMMAND = "sudo seira-service-update --now";

const RELEASE_VERSION = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;

/** The one command that puts the host runner of an npm service in place, from the script of this server's own version. Only a release version X.Y.Z enters the command, because root runs it on the host. */
export function serviceRunnerSetup(version: string): string | undefined {
  if (!RELEASE_VERSION.test(version)) return undefined;
  return `curl -fsSL https://raw.githubusercontent.com/seira-bot/seira/v${version}/deploy/service-update-runner.sh -o service-update-runner.sh && sudo bash service-update-runner.sh --install`;
}

export function serverUpdateStatus(input: {
  install: InstallKind;
  check: UpdateCheck | null;
  facts: HostFacts;
  pending: PendingUpdate | null;
  version: string;
  activeTurns: number;
  now: number;
  /** The update check follows the stable channel, as update.sh does; with SEIRA_UPDATE_CHANNEL=newest it does not. */
  followsStable?: boolean;
  /** This server process runs as a systemd service. */
  service?: boolean;
}): ServerUpdateStatus {
  const { install, check, facts, pending, version, now } = input;
  const base = { current: version, available: check?.available === true, ...(check?.latest ? { latest: check.latest } : {}), activeTurns: input.activeTurns };
  if (install === "desktop" || install === "managed") return { ...base, mode: "none" };
  const runner = facts.writable && facts.runner && (install === "docker" ? facts.runner.layout !== "service" : install === "npm" && facts.runner.layout === "service") ? facts.runner : null;
  const service = runner?.layout === "service";
  const run = runOf(pending, facts.last, version, now);
  const retryAt = pending && !pending.unsent && now - pending.at < REQUEST_GAP_MS ? pending.at + REQUEST_GAP_MS : undefined;
  const extra = { ...(run ? { run } : {}), ...(retryAt ? { retryAt } : {}) };
  if (runner && !runner.release) {
    return { ...base, ...extra, mode: "command", why: "unreleased", command: service ? SERVICE_COMMAND : `cd ${runner.dir} && sudo ./update.sh` };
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
        logs: `cd ${runner.dir} && sudo docker compose logs --tail 50 seira`, setup: `cd ${runner.dir} && sudo ./update-runner.sh --install`,
      };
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
  /** Whether an update runs on the host, or one asked from here is under way. Throws when that can't be read. */
  updating(): Promise<boolean>;
  /** Whether an update this process asked for is not done yet: new bot turns wait for it. False when unreadable. */
  handoff(): boolean;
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
  startedAt?: number;
  lifecycle: Pick<ServerLifecycle, "hold" | "exclusive">;
}): ServerUpdater {
  const { lifecycle } = options;
  const now = options.now ?? Date.now;
  const startedAt = options.startedAt ?? Math.round(performance.timeOrigin);
  const requestFile = options.dir ? join(options.dir, "request", "request") : null;

  const rowFor = (pending: PendingUpdate & { id: string; actor: AdminActor }, action: string, to: string | undefined, after?: Record<string, unknown>) => ({
    category: "config" as const, action, target: { kind: "server", id: pending.id, name: `${pending.from} → ${to ?? "?"}` }, actor: pending.actor,
    ...(after ? { after } : {}),
  });

  /** Writes both rows of a request whose end the host has told, each unless the log has it from before a crash, then marks
   * the request file. False when a row could not be written: the request file keeps what to write, for a later try. */
  async function recordEndNow(): Promise<boolean> {
    const pending = readPending(options.dataDir);
    if (!pending?.id || !pending.actor || pending.recorded) return true;
    const run = runOf(pending, readHostFacts(options.dir).last, options.version, now(), Infinity);
    if (!run || run.outcome === "requested" || run.outcome === "running") return true;
    const owned = { ...pending, id: pending.id, actor: pending.actor };
    const done = run.outcome === "updated" || run.outcome === "unchanged";
    const to = run.target ?? run.to;
    try {
      if (!adminActionRecorded(options.dataDir, owned.id, [REQUEST_ACTION])) await recordAdminAction(options.dataDir, rowFor(owned, REQUEST_ACTION, to));
      if (!adminActionRecorded(options.dataDir, owned.id, [DONE_ACTION, FAILED_ACTION])) {
        await recordAdminAction(options.dataDir, rowFor(owned, done ? DONE_ACTION : FAILED_ACTION, to, { outcome: run.outcome, ...(run.reason ? { reason: run.reason } : {}) }));
      }
      writePending(options.dataDir, { ...pending, recorded: true });
      return true;
    } catch {
      return false;
    }
  }
  let recording: Promise<boolean> | null = null;
  function recordEnd(): Promise<boolean> {
    recording ??= recordEndNow().finally(() => {
      recording = null;
    });
    return recording;
  }
  void recordEnd();

  async function status(): Promise<ServerUpdateStatus> {
    await recordEnd();
    const check = await options.check().catch(() => null);
    const facts = readHostFacts(options.dir);
    const pending = readPending(options.dataDir);
    const answer = serverUpdateStatus({ install: options.install, check, facts, pending, version: options.version, activeTurns: options.activeTurns(), now: now(), followsStable: options.followsStable, service: options.service });
    // A request the host never took is withdrawn, so a runner switched on later does not act on an old press.
    if (answer.run?.outcome === "not-started" && requestFile) rmSync(requestFile, { force: true, recursive: true });
    return answer;
  }

  async function updating(): Promise<boolean> {
    const last = readHostRunStrictly(options.dir);
    if (last?.state === "running" && now() - last.at < RUNNING_FOR_MS) return true;
    const run = runOf(readPendingStrictly(options.dataDir), last, options.version, now());
    return run?.outcome === "requested" || run?.outcome === "running";
  }

  function handoff(): boolean {
    try {
      const pending = readPending(options.dataDir);
      if (!pending || pending.at < startedAt || now() - pending.at > UPDATE_HANDOFF_MS) return false;
      const run = runOf(pending, readHostFacts(options.dir).last, options.version, now());
      return run?.outcome === "requested" || run?.outcome === "running";
    } catch {
      return false;
    }
  }

  async function request(actor: AdminActor, body: ServerUpdateRequest): Promise<{ status: number; body: Record<string, unknown> }> {
    const current = await status();
    if (current.mode !== "button" || !requestFile) {
      return { status: 409, body: { error: "This server can't be updated from the app.", code: "unavailable", status: current } };
    }
    if (current.run?.outcome === "requested" || current.run?.outcome === "running") {
      return { status: 409, body: { error: "This server is already updating.", code: "running", status: current } };
    }
    if (!current.available) return { status: 409, body: { error: "This server is up to date.", code: "up-to-date", status: current } };
    if (current.retryAt) return { status: 429, body: { error: "Wait a few minutes before you ask again.", code: "too-soon", status: current } };
    if (!(await recordEnd())) {
      return { status: 500, body: { error: "The last update could not be written to the activity log. Try again in a moment.", code: "unrecorded", status: current } };
    }
    const held = await lifecycle.hold();
    if (held) return { status: 409, body: { error: LIFECYCLE_HOLD_TEXT[held], code: held, status: current } };
    // Checked with no await before the request file is written: from then on handoff() holds new turns.
    const turns = turnCount(options.activeTurns);
    if (turns === null) return { status: 409, body: { error: LIFECYCLE_HOLD_TEXT.unknown, code: "unknown", status: current } };
    if (turns > 0 && body.interrupt !== true) {
      return { status: 409, body: { error: "A bot is still working. An update stops its current step.", code: "working", status: current } };
    }
    const last = readHostFacts(options.dir).last;
    const pending = { at: now(), baseline: last?.run ?? 0, from: options.version, id: body.id ?? randomUUID(), actor };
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
      writeFileSync(requestFile, `${randomUUID()}\n`, { mode: 0o600, flag: "wx" });
    } catch {
      // The request row is on disk, so the request file stays until the row of how it ended is written too: marked
      // unsent, or as asked when even that can't be written, which the host never takes and so ends as not started.
      try {
        writePending(options.dataDir, { ...pending, unsent: true });
      } catch {}
      return { status: 500, body: { error: "The update could not be asked for: this server can't write its request.", code: "unwritable", status: await status() } };
    }
    return { status: 202, body: { status: await status(), request: pending.id } };
  }

  return {
    status,
    updating,
    handoff,
    request: (actor, body = {}) => lifecycle.exclusive(() => request(actor, body)),
  };
}
