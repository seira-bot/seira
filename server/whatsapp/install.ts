// Installs the native WhatsApp program from the build that this version of Seira pins, by download or from a file.
// Security invariants: the bytes go to a private file without an exec bit, and get their name and the exec bit only
// after the SHA-256 of that file matches the pin; the file is hashed again each time its path is handed out; no
// folder of the install is ever a link; nothing from a request names a path, an address or a hash.
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { roundMb, type WhatsAppInstallFailure, type WhatsAppInstallView } from "../../shared/whatsapp-app.ts";
import {
  downloadPinned, hashFile, hashFileSync, realDirectory, realFile, replaceFile, StandaloneInstallError, standalonePlatformKey, writeAll,
  type PinnedDownloadOptions,
} from "../engine-standalone.ts";
import { macAppStore } from "../mac-app-store.ts";
import { shippedWhatsAppRelease, WHATSAPP_RELEASE_HOSTS, type WhatsAppRelease, type WhatsAppTarget } from "./release.ts";

export const WHATSAPP_INSTALL_FAILED = "Couldn't install WhatsApp. Try again.";
export const WHATSAPP_UNAVAILABLE = "WhatsApp can't be installed on this computer.";
export const WHATSAPP_INSTALL_BUSY = "WhatsApp is being installed or removed. Try again in a moment.";
export const WHATSAPP_UNINSTALL_FAILED = "Couldn't remove WhatsApp. Try again.";

const PART_PREFIX = ".part-";
const FILE_STALL_MS = 60_000;

export type WhatsAppInstallProblem = "unavailable" | "busy" | "cancelled" | "uninstall" | WhatsAppInstallFailure;

const PROBLEM_TEXT: Record<WhatsAppInstallProblem, string> = {
  unavailable: WHATSAPP_UNAVAILABLE,
  busy: WHATSAPP_INSTALL_BUSY,
  cancelled: WHATSAPP_INSTALL_FAILED,
  uninstall: WHATSAPP_UNINSTALL_FAILED,
  download: WHATSAPP_INSTALL_FAILED,
  check: WHATSAPP_INSTALL_FAILED,
};

/** The message is for the person. `problem` says which one it is, and nothing else about the cause leaves the server. */
export class WhatsAppInstallError extends Error {
  readonly problem: WhatsAppInstallProblem;
  constructor(problem: WhatsAppInstallProblem) {
    super(PROBLEM_TEXT[problem]);
    this.problem = problem;
  }
}

export interface WhatsAppInstallerOptions extends Pick<PinnedDownloadOptions, "fetchImpl" | "timeoutMs" | "stallMs"> {
  dataDir: string;
  /** Tests only: the pinned builds, the system, and whether this edition may not download programs. */
  release?: WhatsAppRelease;
  target?: string;
  storeEdition?: boolean;
  /** Stops WhatsApp and closes every file in `wa/`. Uninstall waits for it before it removes anything. */
  stopEngine?: () => Promise<void>;
}

export interface WhatsAppInstaller {
  state(): WhatsAppInstallView;
  /** Downloads and installs the pinned build. Calls that overlap share one run. */
  install(): Promise<void>;
  /** Installs from bytes that the person gave. They must be exactly the pinned build for this system. */
  installFromFile(source: AsyncIterable<Uint8Array>): Promise<void>;
  /** Removes the program and the `wa/` folder, and nothing else. It cancels an install that runs. */
  uninstall(): Promise<void>;
  /** The program to start now, hashed by this call, or null when there is none that this version of Seira pins. */
  verifiedExecutable(): string | null;
  /** True when this version of Seira pins another build than the one that `verifiedExecutable` last gave. */
  newerThanStarted(): boolean;
  /** Removes every build but the pinned one. Call it after the old program has ended. */
  removeOldBuilds(): Promise<void>;
}

interface Operation {
  kind: "install" | "file" | "uninstall";
  abort: AbortController;
  done: Promise<void>;
}

const programFile = (target: string): string => (target.startsWith("win32-") ? "seira-wa.exe" : "seira-wa");

const megabytes = (bytes: number): number => roundMb(bytes / 1024 / 1024);

const warn = (code: string): void => console.warn(`whatsapp install: ${code}`);

export function createWhatsAppInstaller(options: WhatsAppInstallerOptions): WhatsAppInstaller {
  const target = options.target ?? standalonePlatformKey();
  const store = options.storeEdition ?? macAppStore();
  const release = options.release ?? shippedWhatsAppRelease();
  const own = <T>(map: Partial<Record<WhatsAppTarget, T>>): T | undefined => (Object.hasOwn(map, target) ? map[target as WhatsAppTarget] : undefined);
  const pinned = store || release.version === null ? undefined : own(release.builds);
  const build = pinned && release.version !== null ? { ...pinned, version: release.version } : null;
  const runnable = store ? [] : [...(build ? [build] : []), ...(own(release.previous) ?? [])];

  const toolsDir = join(options.dataDir, "tools");
  const root = join(toolsDir, "whatsapp");
  const waDir = join(options.dataDir, "wa");
  const program = programFile(target);

  let operation: Operation | null = null;
  let step: "download" | "check" = "download";
  let receivedBytes = 0;
  let failure: WhatsAppInstallFailure | null = null;
  // Undefined until the first look: hashing the program for every status request would be wasteful.
  let installed: string | null | undefined;
  let started: string | null = null;

  /** The newest installed build whose bytes are pinned. The names come from the pins, never from the folder. */
  function findInstalled(): { version: string; path: string } | null {
    if (!realDirectory(toolsDir) || !realDirectory(root)) return null;
    for (const { version, sha256 } of runnable) {
      const folder = join(root, version);
      const path = join(folder, program);
      try {
        if (realDirectory(folder) && realFile(path) && hashFileSync(path) === sha256) return { version, path };
      } catch {
        // A file that cannot be read is not installed.
      }
    }
    return null;
  }

  async function realFolder(path: string): Promise<void> {
    const info = await lstat(path).catch(() => null);
    if (!info) await mkdir(path, { mode: 0o700 });
    else if (!info.isDirectory()) throw new Error("folder_is_not_plain");
  }

  /** `rm` unlinks a link and never follows one. */
  async function remove(path: string): Promise<void> {
    await rm(path, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
  }

  /** Removes what is in the install folder, except the versions in `keep`. */
  async function sweep(keep: readonly string[]): Promise<void> {
    if (!realDirectory(toolsDir) || !realDirectory(root)) return;
    for (const name of await readdir(root)) {
      // Windows keeps a file that a program still holds open. A later sweep removes it.
      if (!keep.includes(name)) await remove(join(root, name)).catch(() => {});
    }
  }

  /** Fills a private file with `write`, checks the hash of that file, and only then makes it the program. */
  async function place(wanted: NonNullable<typeof build>, write: (part: string) => Promise<void>, signal: AbortSignal): Promise<void> {
    await mkdir(options.dataDir, { recursive: true, mode: 0o700 });
    await realFolder(toolsDir);
    await realFolder(root);
    await sweep(runnable.map((entry) => entry.version));
    const part = join(root, `${PART_PREFIX}${randomUUID()}`);
    try {
      await write(part);
      step = "check";
      await syncFile(part);
      if ((await hashFile(part)) !== wanted.sha256) throw new Error("hash_mismatch");
      signal.throwIfAborted();
      const folder = join(root, wanted.version);
      await realFolder(folder);
      const path = join(folder, program);
      if (!realFile(path)) await remove(path);
      if (process.platform !== "win32") await chmod(part, 0o700);
      await replaceFile(part, path);
      installed = wanted.version;
    } finally {
      await rm(part, { force: true }).catch(() => {});
    }
  }

  /** Copies the bytes to a new private file and stops at the pinned size. */
  async function copyBytes(source: AsyncIterable<Uint8Array>, part: string, maxBytes: number, signal: AbortSignal): Promise<void> {
    const handle = await open(part, "wx", 0o600);
    const bytes = source[Symbol.asyncIterator]();
    let copied = 0;
    try {
      for (;;) {
        const chunk = await nextChunk(bytes, signal, options.stallMs ?? FILE_STALL_MS);
        if (chunk === null) break;
        copied += chunk.byteLength;
        if (copied > maxBytes) throw new Error("file_too_large");
        await writeAll(handle, chunk);
      }
    } finally {
      // Lets go of the stream. It is not awaited: it ends only after a read that still waits.
      void bytes.return?.().catch(() => {});
      await handle.close();
    }
  }

  function run(kind: Operation["kind"], work: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const abort = new AbortController();
    // The work starts after `operation` is set, so everything that it calls sees it.
    const done = Promise.resolve().then(() => work(abort.signal)).finally(() => { operation = null; });
    operation = { kind, abort, done };
    return done;
  }

  function runInstall(kind: "install" | "file", write: (part: string, signal: AbortSignal) => Promise<void>): Promise<void> {
    if (!build) return Promise.reject(new WhatsAppInstallError("unavailable"));
    failure = null;
    receivedBytes = kind === "file" ? build.bytes : 0;
    step = kind === "file" ? "check" : "download";
    return run(kind, async (signal) => {
      try {
        if (kind === "install" && findInstalled()?.version === build.version) {
          installed = build.version;
          return;
        }
        await place(build, (part) => write(part, signal), signal);
      } catch (error) {
        if (signal.aborted) throw new WhatsAppInstallError("cancelled");
        failure = problemOf(error);
        throw new WhatsAppInstallError(failure);
      }
    });
  }

  return {
    state() {
      if (installed === undefined) installed = findInstalled()?.version ?? null;
      if (operation && operation.kind !== "uninstall" && build) {
        return { phase: "installing", step, doneMb: megabytes(receivedBytes), totalMb: megabytes(build.bytes) };
      }
      if (installed !== null) return { phase: "installed" };
      if (!build) return { phase: "unavailable" };
      const totalMb = megabytes(build.bytes);
      return failure ? { phase: "failed", reason: failure, totalMb } : { phase: "idle", totalMb };
    },

    install() {
      if (operation?.kind === "install") return operation.done;
      if (operation) return Promise.reject(new WhatsAppInstallError("busy"));
      return runInstall("install", async (part, signal) => {
        const { url, sha256, bytes } = build!;
        await downloadPinned({ name: "WhatsApp", engine: "whatsapp", hosts: WHATSAPP_RELEASE_HOSTS }, { url, sha256, approxBytes: bytes }, part, {
          fetchImpl: options.fetchImpl, timeoutMs: options.timeoutMs, stallMs: options.stallMs,
          maxBytes: bytes, signal, onProgress: (received) => { receivedBytes = received; },
        });
      });
    },

    installFromFile(source) {
      if (operation) return Promise.reject(new WhatsAppInstallError("busy"));
      return runInstall("file", (part, signal) => copyBytes(source, part, build!.bytes, signal));
    },

    async uninstall() {
      while (operation) {
        const current: Operation = operation;
        if (current.kind === "uninstall") return current.done;
        current.abort.abort();
        await current.done.catch(() => {});
      }
      return run("uninstall", async () => {
        try {
          await options.stopEngine?.();
          if ((await lstat(toolsDir).catch(() => null))?.isSymbolicLink()) throw new Error("folder_is_not_plain");
          await remove(root);
          await remove(waDir);
          failure = null;
          started = null;
        } catch (error) {
          warn(codeOf(error));
          throw new WhatsAppInstallError("uninstall");
        } finally {
          installed = undefined;
        }
      });
    },

    verifiedExecutable() {
      // An uninstall may already have stopped the program, so nothing may start it again.
      const found = operation?.kind === "uninstall" ? null : findInstalled();
      installed = found?.version ?? null;
      started = installed;
      return found?.path ?? null;
    },

    // After an uninstall begins there is nothing to update, and nothing may start the program again.
    newerThanStarted: () => operation?.kind !== "uninstall" && build !== null && started !== null && started !== build.version,

    async removeOldBuilds() {
      if (operation || !build || findInstalled()?.version !== build.version) return;
      await sweep([build.version]);
    },
  };
}

/** The next bytes, or null at the end. It gives up when the install is cancelled or nothing comes for `stallMs`. */
async function nextChunk(bytes: AsyncIterator<Uint8Array>, signal: AbortSignal, stallMs: number): Promise<Uint8Array | null> {
  signal.throwIfAborted();
  let stop: () => void = () => {};
  let timer: NodeJS.Timeout | undefined;
  const stopped = new Promise<never>((_resolve, reject) => {
    stop = () => reject(new Error("file_stalled"));
    timer = setTimeout(stop, stallMs);
    signal.addEventListener("abort", stop, { once: true });
  });
  try {
    const next = await Promise.race([bytes.next(), stopped]);
    return next.done ? null : next.value;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
}

/** Puts the bytes on disk before the file gets its name, so a power cut cannot leave a short program there. */
async function syncFile(path: string): Promise<void> {
  const handle = await open(path, "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** A short word for the log. It never holds a path or an address. */
function codeOf(error: unknown): string {
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string") return code;
  return error instanceof Error && /^[a-z_]{1,40}$/u.test(error.message) ? error.message : "failed";
}

/** Only the network and the release site make a failed download. Wrong bytes and a fault of this computer do not. */
function problemOf(error: unknown): WhatsAppInstallFailure {
  const key = (error as { errorKey?: unknown }).errorKey;
  warn(typeof key === "string" ? key : codeOf(error));
  const badBytes = key === "serverError.install.safetyCheck" || key === "serverError.install.downloadTooLarge" || key === "serverError.install.unofficialDownload";
  return error instanceof StandaloneInstallError && !badBytes ? "download" : "check";
}
