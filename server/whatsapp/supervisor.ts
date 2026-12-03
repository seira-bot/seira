import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomBytes } from "node:crypto";
import { isAbsolute } from "node:path";

import { numberStatusFromWire, type WhatsAppNumberStatus } from "../../shared/whatsapp-number-status.ts";
import { encodeWaCommand, parseWaEvent, type WaEvent, type WaRequestCommand } from "../../shared/whatsapp-wire.ts";
import type {
  WhatsAppDriver,
  WhatsAppDriverEvent,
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
  /** Absolute path of the verified `seira-wa` file. The supervisor starts this file and no shell. */
  executable: string;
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
  /** Pairing waits for the person, so it has its own limit. */
  linkTimeoutMs?: number;
  /** Time between the stop request and the forced kill. */
  stopGraceMs?: number;
  /** Receives a short reason code when the child breaks the contract. The code never holds data from a frame. */
  onProblem?: (code: string) => void;
}

interface Pending {
  number: string;
  type: WaRequestCommand["type"];
  timer: NodeJS.Timeout;
  settle: (result: WhatsAppRequestResult) => void;
}

interface Run {
  proc: ChildProcess;
  ready: boolean;
  closing: boolean;
  exited: boolean;
  unanswered: Set<string>;
  waiters: (() => void)[];
  helloTimer?: NodeJS.Timeout;
  stableTimer?: NodeJS.Timeout;
  killTimer?: NodeJS.Timeout;
}

const LINK_TYPES: ReadonlySet<string> = new Set(["link_qr", "link_code"]);
const CONNECTED_ONLY: ReadonlySet<string> = new Set(["send", "revoke", "typing", "history_request"]);

/**
 * Runs `seira-wa` as one child process for all numbers and restarts it when it ends. Every frame is
 * checked at both ends, replies are bound to the number, the request and the run that made them, and
 * a request with an unknown result is never sent again.
 */
export function createWhatsAppSupervisor(options: WhatsAppSupervisorOptions): WhatsAppDriver {
  if (!isAbsolute(options.executable)) throw new Error("The seira-wa path must be absolute.");
  const spawnChild = options.spawn ?? nodeSpawn;
  const baseEnv = options.baseEnv ?? process.env;
  const stableMs = options.stableMs ?? 60_000;
  const helloTimeoutMs = options.helloTimeoutMs ?? 10_000;
  const requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
  const linkTimeoutMs = options.linkTimeoutMs ?? 180_000;
  const stopGraceMs = options.stopGraceMs ?? 5_000;

  const numbers = new Map<string, WhatsAppNumberStatus>();
  const pending = new Map<string, Pending>();
  const eventListeners = new Set<(event: WhatsAppDriverEvent) => void>();
  const statusListeners = new Set<(numberId: string, status: WhatsAppNumberStatus | undefined) => void>();
  let current: Run | null = null;
  let stopped = true;
  let failures = 0;
  let restartTimer: NodeJS.Timeout | undefined;

  function setStatus(numberId: string, status: WhatsAppNumberStatus | undefined): void {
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

  function endPending(error: WhatsAppRequestError, uncertain: boolean, only?: string): void {
    for (const [id, request] of pending) {
      if (only !== undefined && request.number !== only) continue;
      clearTimeout(request.timer);
      pending.delete(id);
      request.settle({ ok: false, error, uncertain });
    }
  }

  // A connected number stays connected in the UI only while the child runs.
  function markDown(): void {
    for (const [numberId, status] of numbers) {
      if (status.state === "connected") setStatus(numberId, { state: "reconnecting" });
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
    run.killTimer ??= setTimeout(() => {
      try {
        run.proc.kill("SIGKILL");
      } catch {
        // The process may be gone already.
      }
    }, stopGraceMs);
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
    if (current === run) current = null;
    endPending("child_exited", true);
    markDown();
    for (const done of run.waiters.splice(0)) done();
    scheduleRestart();
  }

  function write(run: Run, line: string): "ok" | "busy" | "closed" {
    const stdin = run.proc.stdin;
    if (run.closing || !stdin || stdin.destroyed || !stdin.writable) return "closed";
    if (stdin.writableLength > WA_MAX_WRITE_BACKLOG_BYTES) return "busy";
    stdin.write(line);
    return "ok";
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
      return;
    }
    if (!run.ready) return violation(run, "before_hello");
    if (event.type === "outdated") return emit(event);
    // A number that the server removed is not served any more: its events end here.
    if (!numbers.has(event.number)) return;

    switch (event.type) {
      case "result": {
        const request = pending.get(event.id);
        if (!request) return;
        if (request.number !== event.number) return violation(run, "number_mismatch");
        clearTimeout(request.timer);
        pending.delete(event.id);
        request.settle(event.ok ? { ok: true, message: event.message } : { ok: false, error: event.error ?? "failed", uncertain: false });
        return;
      }
      case "qr":
      case "pair_code": {
        const request = pending.get(event.id);
        if (!request) return;
        if (request.number !== event.number || request.type !== (event.type === "qr" ? "link_qr" : "link_code")) {
          return violation(run, "pairing_mismatch");
        }
        return emit(event);
      }
      case "status":
        return setStatus(event.number, numberStatusFromWire(event));
      case "msg":
      case "history":
      case "newsletter":
      case "call": {
        const key = `${event.number}:${event.eid}`;
        if (run.unanswered.has(key)) return violation(run, "duplicate_event_id");
        if (run.unanswered.size >= WA_MAX_UNANSWERED_EVENTS) return violation(run, "too_many_unanswered");
        run.unanswered.add(key);
        return emit(event);
      }
      case "receipt":
      case "group":
        return emit(event);
    }
  }

  function launch(): void {
    let proc: ChildProcess;
    try {
      proc = spawnChild(options.executable, [...(options.args ?? [])], {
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
    const run: Run = { proc, ready: false, closing: false, exited: false, unanswered: new Set(), waiters: [] };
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
    proc.stdin?.on("error", () => {});
    proc.on("error", () => handleExit(run));
    proc.on("close", () => handleExit(run));
    run.helloTimer = setTimeout(() => {
      if (!run.ready) violation(run, "no_hello");
    }, helloTimeoutMs);
    run.helloTimer.unref?.();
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
      launch();
    },

    stop() {
      stopped = true;
      clearTimeout(restartTimer);
      restartTimer = undefined;
      endPending("shutting_down", true);
      const run = current;
      if (!run || run.exited) return Promise.resolve();
      return new Promise<void>((resolve) => {
        run.waiters.push(resolve);
        const frame = encodeWaCommand({ type: "shutdown" });
        if (frame.ok) write(run, frame.line);
        run.closing = true;
        run.ready = false;
        run.proc.stdin?.end();
        run.killTimer ??= setTimeout(() => {
          try {
            run.proc.kill("SIGKILL");
          } catch {
            // The process may be gone already.
          }
        }, stopGraceMs);
        run.killTimer.unref?.();
      });
    },

    register(numberId, initial = "reconnecting") {
      if (!numbers.has(numberId)) setStatus(numberId, { state: initial });
    },

    unregister(numberId) {
      if (!numbers.has(numberId)) return;
      endPending("removed", true, numberId);
      const run = current;
      if (run) for (const key of run.unanswered) if (key.startsWith(`${numberId}:`)) run.unanswered.delete(key);
      setStatus(numberId, undefined);
    },

    status: (numberId) => numbers.get(numberId),
    statuses: () => numbers,

    request(command: WhatsAppRequest) {
      if (stopped) return refuse("shutting_down");
      const run = current;
      if (!run || !run.ready) return refuse("unavailable");
      const known = numbers.get(command.number);
      if (!known) return refuse("unknown_number");
      if (LINK_TYPES.has(command.type)) {
        if (known.state !== "linking" && known.state !== "signed_out") return refuse("not_allowed");
        for (const request of pending.values()) if (request.number === command.number && LINK_TYPES.has(request.type)) return refuse("busy");
      } else if (CONNECTED_ONLY.has(command.type) && known.state !== "connected") {
        return refuse("not_connected");
      }
      if (pending.size >= WA_MAX_PENDING_REQUESTS) return refuse("busy");

      const id = newRequestId();
      const encoded = encodeWaCommand({ ...command, id } as WaRequestCommand);
      if (!encoded.ok) return refuse("invalid");
      const written = write(run, encoded.line);
      if (written === "busy") return refuse("busy");
      if (written === "closed") return refuse("unavailable");

      return new Promise<WhatsAppRequestResult>((resolve) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          resolve({ ok: false, error: "timeout", uncertain: true });
        }, LINK_TYPES.has(command.type) ? linkTimeoutMs : requestTimeoutMs);
        timer.unref?.();
        pending.set(id, { number: command.number, type: command.type, timer, settle: resolve });
      });
    },

    acknowledge(numberId, eventId: string, outcome: WhatsAppStoredOutcome) {
      const run = current;
      if (!run || !run.ready || !numbers.has(numberId)) return false;
      if (!run.unanswered.delete(`${numberId}:${eventId}`)) return false;
      const encoded = encodeWaCommand({ type: "stored", number: numberId, event: eventId, outcome });
      return encoded.ok && write(run, encoded.line) === "ok";
    },

    setUpdating(updating) {
      for (const [numberId, status] of numbers) {
        if (updating && status.state !== "signed_out") setStatus(numberId, { state: "updating" });
        else if (!updating && status.state === "updating") setStatus(numberId, { state: "reconnecting" });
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
