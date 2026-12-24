import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomBytes } from "node:crypto";
import { isAbsolute } from "node:path";

import { numberStatusFromWire, type WhatsAppNumberStatus } from "../../shared/whatsapp-number-status.ts";
import { encodeWaCommand, isWaNumberId, parseWaEvent, type WaEvent, type WaRequestCommand } from "../../shared/whatsapp-wire.ts";
import type {
  WhatsAppAckResult,
  WhatsAppDriver,
  WhatsAppDriverEvent,
  WhatsAppEventToken,
  WhatsAppRequest,
  WhatsAppRequestError,
  WhatsAppRequestResult,
  WhatsAppStoredOutcome,
} from "./driver.ts";
import { createLineFramer } from "./frame-reader.ts";

/** First wait before a restart. Each next wait doubles, up to `WA_BACKOFF_MAX_MS`. */
export const WA_BACKOFF_FIRST_MS = 1_000;
export const WA_BACKOFF_MAX_MS = 60_000;

/** Requests that may wait for an answer at the same time. */
export const WA_MAX_PENDING_REQUESTS = 64;

/** Events with an `eid` that may wait for the server's `stored` answer at the same time. */
export const WA_MAX_UNANSWERED_EVENTS = 4096;

/** Bytes that may wait in the pipe to the child before a request is refused. */
export const WA_MAX_WRITE_BACKLOG_BYTES = 4 << 20;

/** Wait before the restart that follows `failures` failed runs in a row: 1, 2, 4 ... 60 seconds. */
export function waBackoffMs(failures: number): number {
  return Math.min(WA_BACKOFF_MAX_MS, WA_BACKOFF_FIRST_MS * 2 ** Math.max(0, failures));
}

// Variables that the child may inherit. None holds a secret or an account: they only help it find
// the temporary folder and the system certificates.
const INHERITED_ENV = ["SystemRoot", "TMPDIR", "TEMP", "TMP", "SSL_CERT_FILE", "SSL_CERT_DIR"] as const;

/** The whole environment of the child: its data folder and a short list of system variables. */
export function minimalChildEnv(dataDir: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { SEIRA_WA_DATA_DIR: dataDir };
  for (const name of INHERITED_ENV) {
    const value = base[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

export type SpawnWa = (file: string, args: string[], options: SpawnOptions) => ChildProcess;

export interface WhatsAppSupervisorOptions {
  /**
   * Absolute path of the verified `seira-wa` file. The supervisor starts this file and no shell. A function is asked
   * before every start, so each run gets a file that was checked just now; null means that there is none.
   */
  executable: string | (() => string | null);
  /** Private folder of the WhatsApp data. The child gets it as its working folder and in its environment. */
  dataDir: string;
  /** Arguments for the child. Production passes none: the child needs no port and no option. */
  args?: readonly string[];
  spawn?: SpawnWa;
  baseEnv?: NodeJS.ProcessEnv;
  /** A run that lasts this long after `hello` resets the backoff. */
  stableMs?: number;
  helloTimeoutMs?: number;
  requestTimeoutMs?: number;
  /**
   * Pairing waits for the person, so it has its own limit. `seira-wa` ends a link after 370 seconds and needs up to 40
   * more to undo it.
   */
  linkTimeoutMs?: number;
  /** `seira-wa` ends a download after 100 seconds. */
  downloadTimeoutMs?: number;
  /** Time between the stop request and the forced kill. */
  stopGraceMs?: number;
  /** Receives a short reason code when the child breaks the contract. The code never holds data from a frame. */
  onProblem?: (code: string) => void;
}

interface Pending {
  run: Run;
  number: string;
  type: WaRequestCommand["type"];
  timer: NodeJS.Timeout;
  settle: (result: WhatsAppRequestResult) => void;
}

/** One event that waits for its `stored` answer. It lives and dies with the run that sent it. */
interface Outstanding {
  key: string;
  number: string;
  eid: string;
  /** The registration of the number when the event came. A number that was removed and added again is a new one. */
  registration: number;
}

interface Run {
  proc: ChildProcess;
  ready: boolean;
  closing: boolean;
  exited: boolean;
  /** True when `stop` ended this run. Such a run never schedules a restart. */
  stopRequested: boolean;
  outstanding: Map<WhatsAppEventToken, Outstanding>;
  /** `number:eid` of every outstanding event, to find an engine that reuses an id. */
  eventKeys: Set<string>;
  waiters: (() => void)[];
  helloTimer?: NodeJS.Timeout;
  stableTimer?: NodeJS.Timeout;
  killTimer?: NodeJS.Timeout;
}

const LINK_TYPES: ReadonlySet<string> = new Set(["link_qr", "link_code"]);
const CONNECTED_ONLY: ReadonlySet<string> = new Set(["send", "revoke", "typing", "history_request", "download"]);

/**
 * Runs `seira-wa` as one child process for all numbers and restarts it when it ends. Every frame is
 * checked at both ends, replies are bound to the number, the request and the run that made them, and
 * a request with an unknown result is never sent again.
 */
export function createWhatsAppSupervisor(options: WhatsAppSupervisorOptions): WhatsAppDriver {
  const { executable } = options;
  if (typeof executable === "string" && !isAbsolute(executable)) throw new Error("The seira-wa path must be absolute.");
  const spawnChild = options.spawn ?? nodeSpawn;
  const baseEnv = options.baseEnv ?? process.env;
  const stableMs = options.stableMs ?? 60_000;
  const helloTimeoutMs = options.helloTimeoutMs ?? 10_000;
  const requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
  const linkTimeoutMs = options.linkTimeoutMs ?? 420_000;
  const downloadTimeoutMs = options.downloadTimeoutMs ?? 120_000;
  const stopGraceMs = options.stopGraceMs ?? 5_000;

  const numbers = new Map<string, WhatsAppNumberStatus>();
  // The real status of each number that shows `updating`. The old program can still serve it while an update downloads.
  const underUpdate = new Map<string, WhatsAppNumberStatus>();
  const pending = new Map<string, Pending>();
  const eventListeners = new Set<(event: WhatsAppDriverEvent) => void>();
  const statusListeners = new Set<(numberId: string, status: WhatsAppNumberStatus | undefined) => void>();
  const registrations = new Map<string, number>();
  let registrationSeq = 0;
  let current: Run | null = null;
  let stopped = true;
  // Each `start` and `stop` takes a new number. A start that waits for an old run to end only goes on
  // when no later call came.
  let epoch = 0;
  let failures = 0;
  let restartTimer: NodeJS.Timeout | undefined;

  const realStatus = (numberId: string): WhatsAppNumberStatus | undefined => underUpdate.get(numberId) ?? numbers.get(numberId);

  /** Waiting for a connection is part of an update, so a number that shows `updating` goes on showing it. */
  function setReconnecting(numberId: string, status: WhatsAppNumberStatus = { state: "reconnecting" }): void {
    if (underUpdate.has(numberId)) underUpdate.set(numberId, status);
    else setStatus(numberId, status);
  }

  function isLinking(numberId: string): boolean {
    return [...pending.values()].some((request) => request.number === numberId && LINK_TYPES.has(request.type));
  }

  function setStatus(numberId: string, status: WhatsAppNumberStatus | undefined): void {
    underUpdate.delete(numberId);
    show(numberId, status);
  }

  function show(numberId: string, status: WhatsAppNumberStatus | undefined): void {
    if (status) numbers.set(numberId, status);
    else numbers.delete(numberId);
    for (const listener of statusListeners) {
      try {
        listener(numberId, status);
      } catch {
        // A listener must not break the supervisor.
      }
    }
  }

  function emit(event: WhatsAppDriverEvent): void {
    for (const listener of eventListeners) {
      try {
        listener(event);
      } catch {
        // A listener must not break the supervisor.
      }
    }
  }

  function endPending(error: WhatsAppRequestError, uncertain: boolean, only?: string, run?: Run): void {
    for (const [id, request] of pending) {
      if (only !== undefined && request.number !== only) continue;
      if (run !== undefined && request.run !== run) continue;
      clearTimeout(request.timer);
      pending.delete(id);
      request.settle({ ok: false, error, uncertain });
    }
  }

  // A connected number stays connected in the UI only while the child runs.
  function markDown(): void {
    for (const numberId of numbers.keys()) {
      if (realStatus(numberId)?.state === "connected") setReconnecting(numberId);
    }
  }

  function terminate(run: Run): void {
    if (run.exited) return;
    run.closing = true;
    run.ready = false;
    try {
      run.proc.kill("SIGTERM");
    } catch {
      // The process may be gone already.
    }
    armForcedKill(run);
  }

  // The run stays reserved until `close`. A kill that fails, or a child that survives it, must not end
  // the run, so the kill is sent again and again until the child is gone.
  function forcedKill(run: Run): void {
    if (run.exited) return;
    try {
      run.proc.kill("SIGKILL");
    } catch {
      // The process may be gone already, or the kill failed. Try again after the next wait.
    }
    run.killTimer = setTimeout(() => forcedKill(run), stopGraceMs);
    run.killTimer.unref?.();
  }

  function armForcedKill(run: Run): void {
    run.killTimer ??= setTimeout(() => forcedKill(run), stopGraceMs);
    run.killTimer.unref?.();
  }

  function violation(run: Run, code: string): void {
    if (run.closing) return;
    options.onProblem?.(code);
    terminate(run);
  }

  function scheduleRestart(): void {
    if (stopped || restartTimer) return;
    const delay = waBackoffMs(failures);
    failures += 1;
    restartTimer = setTimeout(() => {
      restartTimer = undefined;
      if (!stopped) launch();
    }, delay);
    restartTimer.unref?.();
  }

  function handleExit(run: Run): void {
    if (run.exited) return;
    run.exited = true;
    run.closing = true;
    run.ready = false;
    clearTimeout(run.helloTimer);
    clearTimeout(run.stableTimer);
    clearTimeout(run.killTimer);
    // Only the active run may change the shared state. A run that is not active has nothing left to change.
    const active = current === run;
    if (active) current = null;
    endPending("child_exited", true, undefined, run);
    if (active) markDown();
    for (const done of run.waiters.splice(0)) done();
    if (active && !run.stopRequested) scheduleRestart();
  }

  // "ok" means the frame is in the pipe. A pipe that is gone, or that fails later, ends the run: the
  // engine then loses the answer with the process and sends the event again after the restart.
  function write(run: Run, line: string, always = false): "ok" | "busy" | "closed" {
    if (run.closing || run.exited) return "closed";
    const stdin = run.proc.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      violation(run, "pipe_closed");
      return "closed";
    }
    if (!always && stdin.writableLength > WA_MAX_WRITE_BACKLOG_BYTES) return "busy";
    stdin.write(line, (error?: Error | null) => {
      if (error) violation(run, "pipe_error");
    });
    return "ok";
  }

  /**
   * Tells the running child every number that is registered. It connects only these, so a removed number does not come
   * back. A list does not wait for room in the pipe: a child that kept an old one would serve a removed number.
   */
  function sendNumbers(): void {
    const run = current;
    if (!run?.ready) return;
    const encoded = encodeWaCommand({ type: "numbers", numbers: [...numbers.keys()].filter(isWaNumberId) });
    if (encoded.ok) write(run, encoded.line, true);
    else violation(run, "numbers_not_sent");
  }

  function handleEvent(run: Run, event: WaEvent): void {
    if (event.type === "hello") {
      if (run.ready) return violation(run, "second_hello");
      run.ready = true;
      clearTimeout(run.helloTimer);
      run.stableTimer = setTimeout(() => {
        failures = 0;
      }, stableMs);
      run.stableTimer.unref?.();
      return sendNumbers();
    }
    if (!run.ready) return violation(run, "before_hello");
    if (event.type === "outdated") return emit(event);
    // A number that the server removed is not served any more: only the answer to its logout gets past here.
    if (!numbers.has(event.number) && event.type !== "result") return;

    switch (event.type) {
      case "result": {
        const request = pending.get(event.id);
        if (!request || request.run !== run) return;
        if (request.number !== event.number) return violation(run, "number_mismatch");
        clearTimeout(request.timer);
        pending.delete(event.id);
        // The child says no status when a link ends without a phone, or when it signs a number out.
        const signedOut = event.ok ? request.type === "logout" : LINK_TYPES.has(request.type) && realStatus(event.number)?.state === "linking";
        if (signedOut && numbers.has(event.number)) setStatus(event.number, { state: "signed_out" });
        request.settle(event.ok ? { ok: true, message: event.message } : { ok: false, error: event.error ?? "failed", uncertain: false });
        return;
      }
      case "qr":
      case "pair_code": {
        const request = pending.get(event.id);
        if (!request || request.run !== run) return;
        if (request.number !== event.number || request.type !== (event.type === "qr" ? "link_qr" : "link_code")) {
          return violation(run, "pairing_mismatch");
        }
        return emit(event);
      }
      case "status": {
        const next = numberStatusFromWire(event);
        // It can still be about the time before the link, because the child checks its numbers beside its other work.
        if (next.state === "signed_out" && isLinking(event.number)) return;
        return next.state === "reconnecting" ? setReconnecting(event.number, next) : setStatus(event.number, next);
      }
      case "msg":
      case "history":
      case "newsletter":
      case "call":
      case "reaction":
      case "poll_vote": {
        const key = `${event.number}:${event.eid}`;
        if (run.eventKeys.has(key)) return violation(run, "duplicate_event_id");
        if (run.outstanding.size >= WA_MAX_UNANSWERED_EVENTS) return violation(run, "too_many_unanswered");
        const registration = registrations.get(event.number);
        if (registration === undefined) return;
        const ackToken = randomBytes(18).toString("base64url") as WhatsAppEventToken;
        run.eventKeys.add(key);
        run.outstanding.set(ackToken, { key, number: event.number, eid: event.eid, registration });
        return emit({ ...event, ackToken });
      }
      case "account":
      case "receipt":
      case "group":
        return emit(event);
    }
  }

  function launch(): void {
    // One child at a time: a new child never starts while another one still runs.
    if (current && !current.exited) return;
    let proc: ChildProcess;
    try {
      const file = typeof executable === "string" ? executable : executable();
      if (file === null || !isAbsolute(file)) throw new Error("There is no seira-wa file to start.");
      proc = spawnChild(file, [...(options.args ?? [])], {
        shell: false,
        stdio: ["pipe", "pipe", "ignore"],
        env: minimalChildEnv(options.dataDir, baseEnv),
        cwd: options.dataDir,
        windowsHide: true,
      });
    } catch {
      options.onProblem?.("spawn_failed");
      markDown();
      scheduleRestart();
      return;
    }
    const run: Run = {
      proc,
      ready: false,
      closing: false,
      exited: false,
      stopRequested: false,
      outstanding: new Map(),
      eventKeys: new Set(),
      waiters: [],
    };
    current = run;
    const framer = createLineFramer();
    proc.stdout?.on("data", (chunk: Buffer) => {
      if (run.closing) return;
      const { frames, error } = framer.push(chunk);
      for (const frame of frames) {
        if (run.closing) return;
        const parsed = parseWaEvent(frame);
        if (!parsed.ok) return violation(run, parsed.error);
        handleEvent(run, parsed.value);
      }
      if (error) violation(run, error);
    });
    proc.stdout?.on("error", () => {});
    proc.stdin?.on("error", () => violation(run, "pipe_error"));
    // An `error` event is not an exit. Only a child that never started is known to be gone. For a child
    // that runs, the error can mean that a kill failed: the run stays reserved, the child is stopped
    // again, and only `close` frees the run.
    proc.on("error", () => {
      if (proc.pid === undefined) {
        options.onProblem?.("spawn_failed");
        handleExit(run);
        return;
      }
      violation(run, "child_error");
    });
    proc.on("close", () => handleExit(run));
    run.helloTimer = setTimeout(() => {
      if (!run.ready) violation(run, "no_hello");
    }, helloTimeoutMs);
    run.helloTimer.unref?.();
  }

  function timeoutMs(type: WhatsAppRequest["type"]): number {
    if (LINK_TYPES.has(type)) return linkTimeoutMs;
    return type === "download" ? downloadTimeoutMs : requestTimeoutMs;
  }

  function newRequestId(): string {
    for (;;) {
      const id = randomBytes(12).toString("base64url");
      if (!pending.has(id)) return id;
    }
  }

  function refuse(error: WhatsAppRequestError, uncertain = false): Promise<WhatsAppRequestResult> {
    return Promise.resolve({ ok: false, error, uncertain });
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      failures = 0;
      const startEpoch = ++epoch;
      const old = current;
      if (old && !old.exited) {
        // A stop still waits for the old child. The new child starts only after that child has ended.
        old.waiters.push(() => {
          if (!stopped && epoch === startEpoch && !current) launch();
        });
        return;
      }
      launch();
    },

    // The promise ends only when the child is confirmed gone (`close`). A child that cannot be stopped keeps
    // the run reserved, and no second child starts.
    stop() {
      stopped = true;
      epoch += 1;
      clearTimeout(restartTimer);
      restartTimer = undefined;
      endPending("shutting_down", true);
      const run = current;
      if (!run || run.exited) return Promise.resolve();
      run.stopRequested = true;
      return new Promise<void>((resolve) => {
        run.waiters.push(resolve);
        const frame = encodeWaCommand({ type: "shutdown" });
        if (frame.ok) write(run, frame.line);
        run.closing = true;
        run.ready = false;
        run.proc.stdin?.end();
        armForcedKill(run);
      });
    },

    register(numberId, initial = "reconnecting") {
      if (numbers.has(numberId)) return;
      registrations.set(numberId, ++registrationSeq);
      setStatus(numberId, { state: initial });
      sendNumbers();
    },

    unregister(numberId) {
      if (!numbers.has(numberId)) return;
      endPending("removed", true, numberId);
      registrations.delete(numberId);
      const run = current;
      if (run) {
        for (const [token, entry] of run.outstanding) {
          if (entry.number !== numberId) continue;
          run.outstanding.delete(token);
          run.eventKeys.delete(entry.key);
        }
      }
      setStatus(numberId, undefined);
      sendNumbers();
    },

    status: (numberId) => numbers.get(numberId),
    statuses: () => numbers,

    request(command: WhatsAppRequest, sent) {
      if (stopped) return refuse("shutting_down");
      const run = current;
      if (!run || !run.ready) return refuse("unavailable");
      const known = realStatus(command.number);
      if (!known && command.type !== "logout") return refuse("unknown_number");
      if (LINK_TYPES.has(command.type)) {
        if (known?.state !== "linking" && known?.state !== "signed_out") return refuse("not_allowed");
        if (isLinking(command.number)) return refuse("busy");
      } else if (CONNECTED_ONLY.has(command.type) && known?.state !== "connected") {
        return refuse("not_connected");
      }
      if (pending.size >= WA_MAX_PENDING_REQUESTS) return refuse("busy");

      const id = newRequestId();
      const encoded = encodeWaCommand({ ...command, id } as WaRequestCommand);
      if (!encoded.ok) return refuse("invalid");
      const written = write(run, encoded.line);
      if (written === "busy") return refuse("busy");
      if (written === "closed") return refuse("unavailable");
      sent?.(id);

      return new Promise<WhatsAppRequestResult>((resolve) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          resolve({ ok: false, error: "timeout", uncertain: true });
        }, timeoutMs(command.type));
        timer.unref?.();
        pending.set(id, { run, number: command.number, type: command.type, timer, settle: resolve });
      });
    },

    acknowledge(token, outcome: WhatsAppStoredOutcome): WhatsAppAckResult {
      const run = current;
      if (!run || run.exited || run.closing || !run.ready) return "refused";
      const entry = run.outstanding.get(token);
      if (!entry) return "refused";
      if (registrations.get(entry.number) !== entry.registration) return "refused";
      const encoded = encodeWaCommand({ type: "stored", number: entry.number, event: entry.eid, outcome });
      if (!encoded.ok) return "refused";
      // The event stays outstanding until the frame is in the pipe.
      const written = write(run, encoded.line);
      if (written === "busy") return "busy";
      if (written === "closed") return "failed";
      run.outstanding.delete(token);
      run.eventKeys.delete(entry.key);
      return "sent";
    },

    setUpdating(updating) {
      if (!updating) {
        for (const [numberId, status] of underUpdate) setStatus(numberId, status);
        return;
      }
      for (const [numberId, status] of numbers) {
        if (underUpdate.has(numberId) || status.state === "signed_out" || status.state === "linking") continue;
        underUpdate.set(numberId, status);
        show(numberId, { state: "updating" });
      }
    },

    onEvent(listener) {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },

    onStatus(listener) {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
  };
}
