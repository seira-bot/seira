import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import {
  antigravityProfileAuthenticated,
  antigravityProfileFree,
  assertAntigravityLookupMayStart,
  trackAntigravityLookup,
  antigravitySignInSeen,
  antigravityTokenPath,
  confirmAntigravitySignIn,
  dropAntigravitySignInMemory,
  finishAntigravityRun,
  holdAntigravitySignIn,
  noteAntigravitySignInRequired,
  removeAntigravitySignIn,
  releaseAntigravitySignIn,
  retryAntigravityPendingTransitions,
  watchAntigravityAccountRuntime,
  type AntigravityProfile,
} from "./antigravity-acp.ts";
import type { AntigravityRuntime } from "./antigravity-runtime.ts";
import { signOutAntigravity } from "./antigravity-sign-in-ledger.ts";
import { readSignInState, writeSignInState, type SignInState } from "./antigravity-sign-in-state.ts";

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    openSync: vi.fn(real.openSync),
    writeSync: vi.fn(real.writeSync),
    fsyncSync: vi.fn(real.fsyncSync),
    renameSync: vi.fn(real.renameSync),
    unlinkSync: vi.fn(real.unlinkSync),
  };
});

const real = await vi.importActual<typeof import("node:fs")>("node:fs");
const runtime: AntigravityRuntime = { executablePath: "/fixture/agy", harnessPath: "/fixture/harness", source: "managed", version: "1.5.19" };
const scratch: string[] = [];

const state = (overrides: Partial<SignInState> = {}): SignInState => ({ accepted: null, refused: [], unaccepted: [], pending: null, confirmed: null, ...overrides });
const stateFileOf = (tokenPath: string) => join(dirname(dirname(tokenPath)), "seira-sign-in.json");
const storedRaw = (tokenPath: string) => JSON.parse(readFileSync(stateFileOf(tokenPath), "utf8")) as SignInState;
const stored = (tokenPath: string) => {
  const { run: _run, ...rest } = storedRaw(tokenPath);
  return rest as SignInState;
};
const errno = (code: string) => Object.assign(new Error(code), { code });

function account(id: string) {
  const baseDir = mkdtempSync(join(tmpdir(), "seira-antigravity-state-"));
  scratch.push(baseDir);
  const tokenPath = antigravityTokenPath(id, baseDir);
  mkdirSync(dirname(tokenPath), { recursive: true });
  const profile = { tokenPath } as AntigravityProfile;
  return { baseDir, tokenPath, profile, id };
}

/** Makes one step of the save fail for the state file only. */
function failing(step: "write" | "file sync" | "rename" | "folder sync", code = "EIO") {
  const isStateScratch = (path: unknown) => typeof path === "string" && path.includes("seira-sign-in.json");
  const openedState = new Set<number>();
  vi.mocked(fs.openSync).mockImplementation(((path: any, ...rest: any[]) => {
    const fd = (real.openSync as any)(path, ...rest);
    if (isStateScratch(path)) openedState.add(fd);
    else if (typeof path === "string" && existsSync(path) && real.statSync(path).isDirectory()) openedState.add(-fd);
    return fd;
  }) as typeof fs.openSync);
  if (step === "write") {
    vi.mocked(fs.writeSync).mockImplementation(((fd: number, ...rest: any[]) => {
      if (openedState.has(fd)) throw errno(code);
      return (real.writeSync as any)(fd, ...rest);
    }) as typeof fs.writeSync);
  }
  if (step === "file sync" || step === "folder sync") {
    vi.mocked(fs.fsyncSync).mockImplementation(((fd: number) => {
      if (step === "file sync" ? openedState.has(fd) : openedState.has(-fd)) throw errno(code);
      return real.fsyncSync(fd);
    }) as typeof fs.fsyncSync);
  }
  if (step === "rename") {
    vi.mocked(fs.renameSync).mockImplementation(((from: any, to: any) => {
      if (isStateScratch(to)) throw errno(code);
      return real.renameSync(from, to);
    }) as typeof fs.renameSync);
  }
}

beforeEach(() => dropAntigravitySignInMemory());

afterEach(async () => {
  vi.mocked(fs.openSync).mockReset().mockImplementation(real.openSync);
  vi.mocked(fs.writeSync).mockReset().mockImplementation(real.writeSync);
  vi.mocked(fs.fsyncSync).mockReset().mockImplementation(real.fsyncSync);
  vi.mocked(fs.renameSync).mockReset().mockImplementation(real.renameSync);
  vi.mocked(fs.unlinkSync).mockReset().mockImplementation(real.unlinkSync);
  while (scratch.length) await removeTempDir(scratch.pop()!);
});

/** A graceful restart: the run ends clean, then memory is gone. */
const restart = () => {
  finishAntigravityRun();
  dropAntigravitySignInMemory();
};
/** A crash or a kill: memory is gone and nothing marks the run clean. */
const crash = () => dropAntigravitySignInMemory();
const recoverStorage = () => {
  vi.mocked(fs.openSync).mockReset().mockImplementation(real.openSync);
  vi.mocked(fs.writeSync).mockReset().mockImplementation(real.writeSync);
  vi.mocked(fs.fsyncSync).mockReset().mockImplementation(real.fsyncSync);
  vi.mocked(fs.renameSync).mockReset().mockImplementation(real.renameSync);
  vi.mocked(fs.unlinkSync).mockReset().mockImplementation(real.unlinkSync);
};
const tmpFilesIn = (tokenPath: string) => readdirSync(dirname(stateFileOf(tokenPath))).filter((name) => name.endsWith(".tmp"));
const stampOf = (tokenPath: string) => {
  const info = real.statSync(tokenPath);
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`;
};

/** A sign-in that its browser session accepted, with a token the runtime wrote: the account's credential. */
function signIn(tokenPath: string, contents = "{}") {
  const key = {};
  holdAntigravitySignIn(tokenPath, key);
  writeFileSync(tokenPath, contents);
  confirmAntigravitySignIn(tokenPath, {}, runtime, key);
}

describe("storing the sign-in state", () => {
  it("syncs the file, replaces the stored one and syncs the folder, in that order", () => {
    const { tokenPath } = account("order");
    const order: string[] = [];
    vi.mocked(fs.fsyncSync).mockImplementation(((fd: number) => { order.push("fsync"); return real.fsyncSync(fd); }) as typeof fs.fsyncSync);
    vi.mocked(fs.renameSync).mockImplementation(((from: any, to: any) => { order.push("rename"); return real.renameSync(from, to); }) as typeof fs.renameSync);
    expect(writeSignInState(tokenPath, state({ refused: ["a"] }))).toBe(true);
    expect(order).toEqual(process.platform === "win32" ? ["fsync", "rename"] : ["fsync", "rename", "fsync"]);
    expect(stored(tokenPath)).toEqual(state({ refused: ["a"] }));
    expect(tmpFilesIn(tokenPath)).toEqual([]);
  });

  it.each([
    { step: "write", code: "ENOSPC" },
    { step: "file sync", code: "EIO" },
    { step: "rename", code: "EIO" },
  ] as const)("keeps the earlier state on disk when the $step fails with $code", ({ step, code }) => {
    const { tokenPath } = account(`fail-${step}`);
    expect(writeSignInState(tokenPath, state({ refused: ["earlier"] }))).toBe(true);
    failing(step, code);
    expect(writeSignInState(tokenPath, state({ confirmed: { runtime: "new" } }))).toBe(false);
    expect(stored(tokenPath)).toEqual(state({ refused: ["earlier"] }));
    expect(readSignInState(tokenPath)).toEqual({ kind: "stored", state: state({ refused: ["earlier"] }) });
    expect(tmpFilesIn(tokenPath)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("reports a failed folder sync, with the replaced file on disk", () => {
    const { tokenPath } = account("fail-folder");
    failing("folder sync");
    expect(writeSignInState(tokenPath, state({ refused: ["a"] }))).toBe(false);
    expect(readSignInState(tokenPath)).toEqual({ kind: "stored", state: state({ refused: ["a"] }) });
  });

  it("keeps the file when nothing is held, since its absence means an account from before the state", () => {
    const { tokenPath } = account("empty");
    expect(readSignInState(tokenPath)).toEqual({ kind: "absent" });
    expect(writeSignInState(tokenPath, state({ accepted: "x" }))).toBe(true);
    expect(writeSignInState(tokenPath, state())).toBe(true);
    expect(stored(tokenPath)).toEqual(state());
  });

  it("does not trust a state next to the scratch file of a commit that did not finish", () => {
    const { tokenPath } = account("interrupted");
    expect(writeSignInState(tokenPath, state({ accepted: "earlier" }))).toBe(true);
    writeFileSync(`${stateFileOf(tokenPath)}.4242.tmp`, JSON.stringify(state({ confirmed: { runtime: "never committed" } })));
    expect(readSignInState(tokenPath)).toEqual({ kind: "untrusted" });
  });

  it("does not trust a missing state next to the scratch file of a first commit that did not finish", () => {
    const { tokenPath } = account("interrupted-first");
    writeFileSync(`${stateFileOf(tokenPath)}.4242.tmp`, JSON.stringify(state({ accepted: "never committed" })));
    expect(readSignInState(tokenPath)).toEqual({ kind: "untrusted" });
  });

  it.each([
    { file: "not json {", why: "cannot be parsed" },
    { file: JSON.stringify({ refused: [], unaccepted: [], pending: null, confirmed: null }), why: "has no accepted record field" },
    { file: JSON.stringify({ ...state(), accepted: 4 }), why: "has an accepted record of the wrong kind" },
    { file: "null", why: "holds nothing" },
  ])("does not trust a state file that $why", ({ file }) => {
    const { tokenPath } = account("invalid");
    writeFileSync(stateFileOf(tokenPath), file);
    expect(readSignInState(tokenPath)).toEqual({ kind: "untrusted" });
  });
});

describe("the stored credential after a restart", () => {
  it("does not authorize a host CLI from a file in its profile", async () => {
    const { tokenPath, profile } = account("cli");
    writeFileSync(tokenPath, "{}");
    expect(await antigravityProfileAuthenticated(profile, { executablePath: "/fixture/agy", harnessPath: null, version: null })).toBe(false);
  });

  it("is usable after a sign-in was accepted, and the accepted record is on disk", async () => {
    const { tokenPath, profile } = account("accept-restart");
    signIn(tokenPath);
    expect(stored(tokenPath)).toEqual(state({ accepted: stampOf(tokenPath) }));
    expect(await antigravityProfileAuthenticated(profile, runtime)).toBe(true);
    restart();
    expect(await antigravityProfileAuthenticated(profile, runtime)).toBe(true);
    expect(stored(tokenPath).accepted).toBe(stampOf(tokenPath));
  });

  it("is usable when the account predates the stored state, and the accepted record is written", async () => {
    const { tokenPath, profile } = account("legacy");
    writeFileSync(tokenPath, "{}");
    expect(existsSync(stateFileOf(tokenPath))).toBe(false);
    expect(await antigravityProfileAuthenticated(profile, runtime)).toBe(true);
    expect(stored(tokenPath)).toEqual(state({ accepted: stampOf(tokenPath) }));
    restart();
    expect(await antigravityProfileAuthenticated(profile, runtime)).toBe(true);
  });

  it("is unavailable for this run for an account that predates the stored state when the record cannot be written", async () => {
    const { tokenPath, profile } = account("legacy-unwritable");
    writeFileSync(tokenPath, "{}");
    failing("rename");
    expect(await antigravityProfileAuthenticated(profile, runtime)).toBe(false);
    expect(existsSync(stateFileOf(tokenPath))).toBe(false);
    recoverStorage();
    restart();
    expect(await antigravityProfileAuthenticated(profile, runtime)).toBe(true);
  });

  it("is unusable when the state exists and names no accepted token", async () => {
    const { tokenPath, profile } = account("no-record");
    writeFileSync(tokenPath, "{}");
    expect(writeSignInState(tokenPath, state())).toBe(true);
    expect(await antigravityProfileAuthenticated(profile, runtime)).toBe(false);
    restart();
    expect(await antigravityProfileAuthenticated(profile, runtime)).toBe(false);
  });

  it("is unusable when the state names another token as accepted", async () => {
    const { tokenPath, profile } = account("other-token");
    writeFileSync(tokenPath, "{}");
    expect(writeSignInState(tokenPath, state({ accepted: "1:2:3:4" }))).toBe(true);
    restart();
    expect(await antigravityProfileAuthenticated(profile, runtime)).toBe(false);
  });

  it("is unusable when the state file cannot be read, until a sign-in is accepted", async () => {
    const { baseDir, tokenPath, profile, id } = account("unreadable");
    signIn(tokenPath);
    writeFileSync(stateFileOf(tokenPath), "{ torn");
    crash();
    expect(await antigravityProfileAuthenticated(profile, runtime)).toBe(false);
    restart();
    expect(await antigravityProfileAuthenticated(profile, runtime)).toBe(false);
    await removeAntigravitySignIn(id, baseDir);
    signIn(tokenPath, '{"new":true}');
    expect(await antigravityProfileAuthenticated(profile, runtime)).toBe(true);
    restart();
    expect(await antigravityProfileAuthenticated(profile, runtime)).toBe(true);
  });

  it("is unusable after a commit left its scratch file, until a sign-in is accepted and clears it", async () => {
    const { baseDir, tokenPath, profile, id } = account("scratch-left");
    signIn(tokenPath);
    writeFileSync(`${stateFileOf(tokenPath)}.4242.tmp`, JSON.stringify(state()));
    restart();
    expect(await antigravityProfileAuthenticated(profile, runtime)).toBe(false);
    restart();
    expect(await antigravityProfileAuthenticated(profile, runtime)).toBe(false);
    await removeAntigravitySignIn(id, baseDir);
    signIn(tokenPath, '{"new":true}');
    expect(tmpFilesIn(tokenPath)).toEqual([]);
    restart();
    expect(await antigravityProfileAuthenticated(profile, runtime)).toBe(true);
  });

  it("is unusable after a sign-in under way when the process ended", async () => {
    const { tokenPath, profile } = account("pending");
    signIn(tokenPath);
    holdAntigravitySignIn(tokenPath, {});
    writeFileSync(tokenPath, '{"written":"by the sign-in"}');
    expect(stored(tokenPath).pending).not.toBeNull();
    restart();
    expect(await antigravityProfileAuthenticated(profile, runtime)).toBe(false);
  });

  it("keeps the earlier credential after a sign-in under way that wrote nothing", async () => {
    const { tokenPath, profile } = account("pending-untouched");
    signIn(tokenPath);
    holdAntigravitySignIn(tokenPath, {});
    restart();
    expect(await antigravityProfileAuthenticated(profile, runtime)).toBe(true);
  });

  it("is unusable after a refusal, on disk and after a restart", async () => {
    const { tokenPath, profile } = account("refused");
    signIn(tokenPath);
    const stamp = stampOf(tokenPath);
    noteAntigravitySignInRequired(tokenPath, runtime);
    expect(existsSync(tokenPath)).toBe(false);
    expect(stored(tokenPath)).toMatchObject({ accepted: null, refused: [stamp] });
    expect(await antigravityProfileAuthenticated(profile, runtime)).toBe(false);
    restart();
    expect(await antigravityProfileAuthenticated(profile, runtime)).toBe(false);
  });

  it("is unusable after a sign-out, on disk and after a restart, even if a runtime writes a token again", async () => {
    const { baseDir, tokenPath, profile, id } = account("signed-out");
    signIn(tokenPath);
    await removeAntigravitySignIn(id, baseDir);
    expect(stored(tokenPath)).toEqual(state({ signedOut: true }));
    expect(existsSync(tokenPath)).toBe(false);
    writeFileSync(tokenPath, '{"written":"as a runtime exits"}');
    expect(await antigravityProfileAuthenticated(profile, runtime)).toBe(false);
    restart();
    expect(await antigravityProfileAuthenticated(profile, runtime)).toBe(false);
  });
});

describe("an authentication transition that cannot be stored", () => {
  it("does not start a sign-in, and holds nothing", () => {
    const { tokenPath } = account("hold-fails");
    failing("rename");
    expect(() => holdAntigravitySignIn(tokenPath, {})).toThrowError(/cannot start/u);
    expect(existsSync(stateFileOf(tokenPath))).toBe(false);
    vi.mocked(fs.renameSync).mockImplementation(real.renameSync);
    expect(() => holdAntigravitySignIn(tokenPath, {})).not.toThrow();
    expect(stored(tokenPath).pending).toEqual({ before: null });
  });

  it.each([
    { written: "no token", step: "rename" },
    { written: "a token the sign-in wrote", step: "write" },
    { written: "a token the sign-in wrote", step: "file sync" },
  ] as const)("does not count a sign-in with $written when the $step fails, and a restart reads it signed out", async ({ written, step }) => {
    const { tokenPath, profile } = account(`confirm-fails-${step}-${written.length}`);
    const key = {};
    holdAntigravitySignIn(tokenPath, key);
    if (written !== "no token") writeFileSync(tokenPath, "{}");
    failing(step, "ENOSPC");
    expect(() => confirmAntigravitySignIn(tokenPath, {}, runtime, key)).toThrowError(/could not be saved/u);
    expect(await antigravityProfileAuthenticated(profile, runtime)).toBe(false);
    expect(stored(tokenPath).accepted).toBeNull();
    expect(stored(tokenPath).confirmed).toBeNull();

    restart();
    expect(await antigravityProfileAuthenticated(profile, runtime)).toBe(false);
    vi.mocked(fs.renameSync).mockImplementation(real.renameSync);
    vi.mocked(fs.writeSync).mockImplementation(real.writeSync);
    vi.mocked(fs.fsyncSync).mockImplementation(real.fsyncSync);
    if (written !== "no token") expect(() => holdAntigravitySignIn(tokenPath, {})).toThrowError(/nobody accepted/u);
    else expect(() => holdAntigravitySignIn(tokenPath, {})).not.toThrow();
  });

  /** The state commit of the second step fails at `step`; the token removal of the first step works. */
  type Transition = "refusal" | "sign-out";
  const TRANSITIONS: Transition[] = ["refusal", "sign-out"];

  function failTokenRemoval(tokenPath: string) {
    vi.mocked(fs.unlinkSync).mockImplementation(((path: any, ...rest: any[]) => {
      if (path === tokenPath) throw errno("EIO");
      return (real.unlinkSync as any)(path, ...rest);
    }) as typeof fs.unlinkSync);
  }

  async function transition(kind: Transition, account_: ReturnType<typeof account>): Promise<"done" | "not done"> {
    if (kind === "refusal") {
      noteAntigravitySignInRequired(account_.tokenPath, runtime);
      return "done";
    }
    try {
      await removeAntigravitySignIn(account_.id, account_.baseDir);
      return "done";
    } catch (error) {
      expect((error as Error).message).toMatch(/Signing out could not be saved/u);
      return "not done";
    }
  }

  describe.each(TRANSITIONS)("an accepted credential and a %s that cannot be stored in full", (kind) => {
    it.each([
      { step: "write", code: "ENOSPC" },
      { step: "file sync", code: "EIO" },
      { step: "rename", code: "EIO" },
    ] as const)("is unavailable after a restart when the accepted record cannot be cleared ($step, $code)", async ({ step, code }) => {
      const handle = account(`${kind}-state-${step}`);
      signIn(handle.tokenPath);
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(true);
      failing(step, code);
      const outcome = await transition(kind, handle);
      expect(outcome).toBe(kind === "sign-out" ? "not done" : "done");
      expect(existsSync(handle.tokenPath)).toBe(false);
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(false);
      restart();
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(false);
      expect(existsSync(handle.tokenPath)).toBe(false);
      writeFileSync(handle.tokenPath, '{"written":"by a runtime as it exits"}');
      restart();
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(false);
    });

    it("is unavailable after a restart when the token cannot be taken out of use", async () => {
      const handle = account(`${kind}-token-fails`);
      signIn(handle.tokenPath);
      failTokenRemoval(handle.tokenPath);
      const outcome = await transition(kind, handle);
      expect(outcome).toBe(kind === "sign-out" ? "not done" : "done");
      expect(existsSync(handle.tokenPath)).toBe(true);
      expect(stored(handle.tokenPath).accepted).toBeNull();
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(false);
      restart();
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(false);
    });

    it("is unavailable after a restart when the disk refuses every change, also when the exit cannot store anything; the sign-out reports failure", async () => {
      const handle = account(`${kind}-all-fail`);
      signIn(handle.tokenPath);
      const accepted = stored(handle.tokenPath).accepted;
      failTokenRemoval(handle.tokenPath);
      failing("rename", "EROFS");
      const outcome = await transition(kind, handle);
      expect(outcome).toBe(kind === "sign-out" ? "not done" : "done");
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(false);
      expect(stored(handle.tokenPath).accepted).toBe(accepted);
      finishAntigravityRun();
      expect(storedRaw(handle.tokenPath).run?.clean).toBe(false);
      recoverStorage();
      crash();
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(false);
    });

    it("completes the pending transition at a graceful exit once storage works, and the next start reads signed out", async () => {
      const handle = account(`${kind}-exit-recovered`);
      signIn(handle.tokenPath);
      failTokenRemoval(handle.tokenPath);
      failing("rename", "EROFS");
      await transition(kind, handle);
      recoverStorage();
      restart();
      expect(stored(handle.tokenPath).accepted).toBeNull();
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(false);
    });

    it("clears both the token and the accepted record when every step works", async () => {
      const handle = account(`${kind}-works`);
      signIn(handle.tokenPath);
      expect(await transition(kind, handle)).toBe("done");
      expect(existsSync(handle.tokenPath)).toBe(false);
      expect(stored(handle.tokenPath).accepted).toBeNull();
      restart();
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(false);
    });
  });

  it("keeps a token that was never accepted unusable after a restart when its refusal cannot be stored", async () => {
    const { baseDir, tokenPath, profile, id } = account("refusal-fails");
    signIn(tokenPath);
    await removeAntigravitySignIn(id, baseDir);
    writeFileSync(tokenPath, '{"written":"by a runtime nobody signed in"}');
    failing("file sync");
    noteAntigravitySignInRequired(tokenPath, runtime);
    expect(await antigravityProfileAuthenticated(profile, runtime)).toBe(false);
    restart();
    expect(await antigravityProfileAuthenticated(profile, runtime)).toBe(false);
  });


  /** A sign-in its browser session accepted that stored no token: the runtime keeps the login itself. */
  function confirmWithoutToken(tokenPath: string) {
    const key = {};
    holdAntigravitySignIn(tokenPath, key);
    confirmAntigravitySignIn(tokenPath, {}, runtime, key);
  }

  describe.each(TRANSITIONS)("an account whose sign-in was confirmed without a stored token and a %s that cannot be stored in full", (kind) => {
    it("reads signed in after a restart while the stored state records the confirmation", async () => {
      const handle = account(`${kind}-confirmed-works`);
      confirmWithoutToken(handle.tokenPath);
      restart();
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(true);
    });

    it.each([
      { step: "write", code: "ENOSPC" },
      { step: "file sync", code: "EIO" },
      { step: "folder sync", code: "EIO" },
    ] as const)("reads signed out after a restart ($step, $code)", async ({ step, code }) => {
      const handle = account(`${kind}-confirmed-${step}`);
      confirmWithoutToken(handle.tokenPath);
      failing(step, code);
      expect(await transition(kind, handle)).toBe(kind === "sign-out" ? "not done" : "done");
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(false);
      recoverStorage();
      restart();
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(false);
    });

    it("reads signed out after a restart when the disk refuses every change, and retries until it is stored", async () => {
      const handle = account(`${kind}-confirmed-all-fail`);
      confirmWithoutToken(handle.tokenPath);
      failing("rename");
      expect(await transition(kind, handle)).toBe(kind === "sign-out" ? "not done" : "done");
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(false);
      recoverStorage();
      retryAntigravityPendingTransitions();
      expect(stored(handle.tokenPath).confirmed).toBeNull();
      restart();
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(false);
    });
  });

  describe.each(TRANSITIONS)("an accepted token and a %s that the disk refuses in every step", (kind) => {
    it("keeps the account unavailable, then completes the transition when the account is used after storage recovers", async () => {
      const handle = account(`${kind}-retry-on-use`);
      signIn(handle.tokenPath);
      failTokenRemoval(handle.tokenPath);
      failing("rename");
      expect(await transition(kind, handle)).toBe(kind === "sign-out" ? "not done" : "done");
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(false);
      recoverStorage();
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(false);
      expect(existsSync(handle.tokenPath)).toBe(false);
      expect(stored(handle.tokenPath).accepted).toBeNull();
      restart();
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(false);
    });

    it("completes the transition on the timer", async () => {
      vi.useFakeTimers();
      try {
        const handle = account(`${kind}-retry-timer`);
        signIn(handle.tokenPath);
        failTokenRemoval(handle.tokenPath);
        failing("rename");
        await transition(kind, handle);
        recoverStorage();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(existsSync(handle.tokenPath)).toBe(false);
        expect(stored(handle.tokenPath).accepted).toBeNull();
        restart();
        expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("completes the transition at shutdown", async () => {
      const handle = account(`${kind}-retry-exit`);
      signIn(handle.tokenPath);
      failTokenRemoval(handle.tokenPath);
      failing("rename");
      await transition(kind, handle);
      recoverStorage();
      retryAntigravityPendingTransitions();
      restart();
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(false);
    });
  });

  describe("the lease at start", () => {
    it("keeps an accepted token unavailable for the run when the state cannot be renewed, and renews it at the next sign-in attempt", async () => {
      const handle = account("lease-token");
      signIn(handle.tokenPath);
      restart();
      failing("write", "ENOSPC");
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(false);
      expect(() => holdAntigravitySignIn(handle.tokenPath, {})).toThrow(/cannot start/u);
      recoverStorage();
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(false);
      holdAntigravitySignIn(handle.tokenPath, {});
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(true);
    });

    it("keeps a stored confirmation unavailable for the run when the state cannot be renewed", async () => {
      const handle = account("lease-confirmed");
      confirmWithoutToken(handle.tokenPath);
      restart();
      failing("rename");
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(false);
      recoverStorage();
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(false);
    });
  });

  describe("the run marker", () => {
    it("keeps an accepted credential after a graceful exit with nothing pending", async () => {
      const handle = account("run-clean");
      signIn(handle.tokenPath);
      restart();
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(true);
      expect(storedRaw(handle.tokenPath).run?.clean).toBe(false);
    });

    it("keeps a stored confirmation after a graceful exit with nothing pending", async () => {
      const handle = account("run-clean-confirmed");
      confirmWithoutToken(handle.tokenPath);
      restart();
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(true);
    });

    it("reads an accepted credential as unavailable after a crash, until a new sign-in commits", async () => {
      const handle = account("run-crash");
      signIn(handle.tokenPath);
      crash();
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(false);
      signIn(handle.tokenPath, '{"again":true}');
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(true);
      restart();
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(true);
    });

    it("reads a stored confirmation as unavailable after a crash", async () => {
      const handle = account("run-crash-confirmed");
      confirmWithoutToken(handle.tokenPath);
      crash();
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(false);
    });

    it("keeps the run unclean when the final write is refused, and the next start reads unavailable", async () => {
      const handle = account("run-final-write-refused");
      signIn(handle.tokenPath);
      failing("rename");
      finishAntigravityRun();
      recoverStorage();
      crash();
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(false);
    });

    it("keeps the account signed out when a sign-out after the clean mark cannot be stored and its token stays", async () => {
      const handle = account("run-marked-sign-out");
      signIn(handle.tokenPath);
      finishAntigravityRun();
      expect(storedRaw(handle.tokenPath).run?.clean).toBe(true);
      failing("write", "ENOSPC");
      vi.mocked(fs.unlinkSync).mockImplementation(() => { throw errno("EACCES"); });
      expect(signOutAntigravity(handle.tokenPath)).toBe(false);
      crash();
      recoverStorage();
      expect(existsSync(handle.tokenPath)).toBe(true);
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(false);
    });

    it("keeps a refreshed token unusable when its lookup is refused after the clean mark and the disk is full", async () => {
      const handle = account("run-marked-refused");
      signIn(handle.tokenPath, '{"client_id":"c","refresh_token":"r","v":1}');
      const seen = antigravitySignInSeen(handle.tokenPath);
      finishAntigravityRun();
      writeFileSync(handle.tokenPath, '{"client_id":"c","refresh_token":"r","v":22}');
      failing("write", "ENOSPC");
      noteAntigravitySignInRequired(handle.tokenPath, runtime, seen);
      crash();
      recoverStorage();
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(false);
    });

    it("keeps the account signed out when the clean mark reached the disk but reported a failure, and a refusal after it cannot be stored", async () => {
      const handle = account("run-marked-half");
      signIn(handle.tokenPath, '{"client_id":"c","refresh_token":"r","v":1}');
      const seen = antigravitySignInSeen(handle.tokenPath);
      failing("folder sync");
      finishAntigravityRun();
      recoverStorage();
      expect(storedRaw(handle.tokenPath).run?.clean).toBe(true);
      writeFileSync(handle.tokenPath, '{"client_id":"c","refresh_token":"r","v":22}');
      failing("write", "ENOSPC");
      noteAntigravitySignInRequired(handle.tokenPath, runtime, seen);
      crash();
      recoverStorage();
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(false);
    });

    it("marks the run clean again after a write that followed the first mark", async () => {
      const handle = account("run-marked-twice");
      signIn(handle.tokenPath);
      finishAntigravityRun();
      signIn(handle.tokenPath, '{"again":true}');
      expect(storedRaw(handle.tokenPath).run?.clean).toBe(false);
      restart();
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(true);
    });

    it("keeps a legacy install with no state file usable after the first start", async () => {
      const handle = account("run-legacy");
      writeFileSync(handle.tokenPath, "{}");
      expect(existsSync(stateFileOf(handle.tokenPath))).toBe(false);
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(true);
      expect(storedRaw(handle.tokenPath).run).toMatchObject({ clean: false });
      restart();
      expect(await antigravityProfileAuthenticated(handle.profile, runtime)).toBe(true);
    });
  });
});

describe("a token that a live runtime refreshes more than once", () => {
  /** Two runtimes of one account; each one's exit is in the test's hands. */
  function twoRuntimes(id: string) {
    const { tokenPath, profile } = account(id);
    signIn(tokenPath, "{\"v\":1}");
    const ends: Array<() => void> = [];
    const watches = [0, 1].map(() => watchAntigravityAccountRuntime(tokenPath, new Promise<void>((resolve) => ends.push(resolve))));
    const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
    return { tokenPath, profile, watches, end: async (index: number) => { ends[index]!(); await settle(); } };
  }

  it("accepts the second refresh of the same live runtime", async () => {
    const { tokenPath, profile, end } = twoRuntimes("second-refresh");
    writeFileSync(tokenPath, "{\"v\":22}");
    await end(1);
    expect(stored(tokenPath).accepted).toBe(stampOf(tokenPath));
    writeFileSync(tokenPath, "{\"v\":333}");
    await end(0);
    expect(stored(tokenPath).accepted).toBe(stampOf(tokenPath));
    expect(await antigravityProfileAuthenticated(profile, runtime)).toBe(true);
    restart();
    expect(await antigravityProfileAuthenticated(profile, runtime)).toBe(true);
  });

  it("does not move the stamp of a refused runtime, so its later token is not accepted", async () => {
    const { tokenPath, profile, watches, end } = twoRuntimes("refused-no-move");
    const accepted = stored(tokenPath).accepted;
    watches[0]!.refuse();
    writeFileSync(tokenPath, "{\"v\":22}");
    await end(1);
    expect(stored(tokenPath).accepted).toBe(accepted);
    await end(0);
    expect(stored(tokenPath).accepted).toBe(accepted);
    expect(await antigravityProfileAuthenticated(profile, runtime)).toBe(false);
  });

  it("does not accept a token written by a runtime that has not vouched", async () => {
    const { tokenPath, profile } = account("not-vouched");
    signIn(tokenPath, "{\"v\":1}");
    const accepted = stored(tokenPath).accepted;
    let endLookup = () => {};
    let endTurn = () => {};
    watchAntigravityAccountRuntime(tokenPath, new Promise<void>((resolve) => { endLookup = resolve; }), false);
    watchAntigravityAccountRuntime(tokenPath, new Promise<void>((resolve) => { endTurn = resolve; }));
    writeFileSync(tokenPath, "{\"v\":22}");
    endTurn();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stored(tokenPath).accepted).toBe(accepted);
    endLookup();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stored(tokenPath).accepted).toBe(accepted);
    expect(await antigravityProfileAuthenticated(profile, runtime)).toBe(false);
  });
});

describe("a refresh of the accepted Google sign-in that no turn vouched for", () => {
  const token = (refreshToken: string, access: string) => JSON.stringify({ client_id: "fixture", refresh_token: refreshToken, access });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  function signedIn(id: string) {
    const acct = account(id);
    signIn(acct.tokenPath, token("own", "first"));
    const lookup = () => {
      let end = () => {};
      const watch = watchAntigravityAccountRuntime(acct.tokenPath, new Promise<void>((resolve) => { end = resolve; }), false);
      return { watch, end: async () => { end(); await settle(); } };
    };
    return { ...acct, lookup, reads: () => antigravityProfileAuthenticated(acct.profile, runtime) };
  }

  it("stays signed in while a model lookup runs, without storing the refresh, and after the lookup fails", async () => {
    const { tokenPath, lookup, reads } = signedIn("own-refresh-lookup");
    const accepted = stored(tokenPath).accepted;
    const running = lookup();
    writeFileSync(tokenPath, token("own", "refreshed by the lookup"));
    expect(await reads()).toBe(true);
    expect(stored(tokenPath).accepted).toBe(accepted);
    await running.end();
    expect(await reads()).toBe(true);
    expect(stored(tokenPath).accepted).toBe(stampOf(tokenPath));
    restart();
    expect(await reads()).toBe(true);
  });

  it("accepts the refresh of a turn that started on a refresh not stored yet", async () => {
    const { tokenPath, lookup, reads } = signedIn("own-refresh-turn");
    const running = lookup();
    writeFileSync(tokenPath, token("own", "refreshed by the lookup"));
    let endTurn = () => {};
    watchAntigravityAccountRuntime(tokenPath, new Promise<void>((resolve) => { endTurn = resolve; }));
    writeFileSync(tokenPath, token("own", "refreshed by the turn"));
    await running.end();
    endTurn();
    await settle();
    expect(stored(tokenPath).accepted).toBe(stampOf(tokenPath));
    expect(await reads()).toBe(true);
  });

  it("stays signed in after a restart when a runtime refreshed the token after the state was stored", async () => {
    const { tokenPath, reads } = signedIn("own-refresh-restart");
    restart();
    writeFileSync(tokenPath, token("own", "refreshed late"));
    expect(await reads()).toBe(true);
  });

  it("reads signed out for another sign-in's token, during a lookup and after a restart", async () => {
    const { tokenPath, lookup, reads } = signedIn("own-refresh-foreign");
    const running = lookup();
    writeFileSync(tokenPath, token("another", "lookup"));
    expect(await reads()).toBe(false);
    await running.end();
    expect(await reads()).toBe(false);
    restart();
    expect(await reads()).toBe(false);
  });

  it("reads signed out once the lookup that refreshed the token is refused, before and after it exits and after a restart", async () => {
    const { tokenPath, lookup, reads } = signedIn("own-refresh-refused");
    const running = lookup();
    writeFileSync(tokenPath, token("own", "refreshed by the lookup"));
    expect(await reads()).toBe(true);
    running.watch.refuse();
    expect(await reads()).toBe(false);
    writeFileSync(tokenPath, token("own", "written after the refusal"));
    expect(await reads()).toBe(false);
    restart();
    expect(await reads()).toBe(false);
  });

  it("ends the accepted sign-in when Google refuses a refresh that is not stored yet", async () => {
    const { tokenPath, lookup, reads } = signedIn("own-refresh-refused-turn");
    const running = lookup();
    writeFileSync(tokenPath, token("own", "refreshed by the lookup"));
    noteAntigravitySignInRequired(tokenPath, undefined);
    writeFileSync(tokenPath, token("own", "written after the refusal"));
    expect(await reads()).toBe(false);
    await running.end();
    expect(await reads()).toBe(false);
    restart();
    expect(await reads()).toBe(false);
  });

  it("stays signed in when a runtime that nothing watches refreshed the token", async () => {
    const { tokenPath, reads } = signedIn("own-refresh-unwatched");
    writeFileSync(tokenPath, token("own", "refreshed by a background call"));
    expect(await reads()).toBe(true);
    expect(stored(tokenPath).accepted).toBe(stampOf(tokenPath));
  });

  /** A lookup that refreshed the token and was then refused, noted as the model lookup notes it. */
  function refusedLookup(id: string) {
    const acct = signedIn(id);
    const seen = antigravitySignInSeen(acct.tokenPath);
    const running = acct.lookup();
    writeFileSync(acct.tokenPath, token("own", "refreshed by the lookup"));
    const refuse = () => {
      noteAntigravitySignInRequired(acct.tokenPath, runtime, seen);
      running.watch.refuse();
    };
    return { ...acct, running, refuse };
  }

  it("keeps a refusal after the refused lookup exited, also while another lookup runs", async () => {
    const { tokenPath, lookup, reads, running, refuse } = refusedLookup("refusal-after-exit");
    const other = lookup();
    refuse();
    await running.end();
    writeFileSync(tokenPath, token("own", "written later"));
    expect(await reads()).toBe(false);
    await other.end();
    expect(await reads()).toBe(false);
    restart();
    expect(await reads()).toBe(false);
  });

  it("keeps a refusal when the refused lookup writes after the server finished its run", async () => {
    const { tokenPath, reads, refuse } = refusedLookup("refusal-after-finish");
    refuse();
    restart();
    writeFileSync(tokenPath, token("own", "written after the server finished"));
    expect(await reads()).toBe(false);
  });

  it("keeps a refusal that found an unfinished token file, across a restart", async () => {
    const { tokenPath, reads } = signedIn("refusal-torn-file");
    writeFileSync(tokenPath, '{"client_id":');
    noteAntigravitySignInRequired(tokenPath, undefined);
    restart();
    writeFileSync(tokenPath, token("own", "written later"));
    expect(await reads()).toBe(false);
  });

  it("ends the accepted sign-in when a turn is refused over an unfinished token file", async () => {
    const { tokenPath, reads } = signedIn("turn-refused-torn-file");
    let endTurn = () => {};
    watchAntigravityAccountRuntime(tokenPath, new Promise<void>((resolve) => { endTurn = resolve; }));
    writeFileSync(tokenPath, '{"client_id":');
    noteAntigravitySignInRequired(tokenPath, undefined);
    writeFileSync(tokenPath, token("own", "written later"));
    expect(await reads()).toBe(false);
    endTurn();
    await settle();
    expect(await reads()).toBe(false);
  });

  it("keeps a refresh of a lookup that started over an unfinished token file out once it is refused", async () => {
    const { tokenPath, lookup, reads } = signedIn("lookup-torn-file");
    writeFileSync(tokenPath, '{"client_id":');
    const seen = antigravitySignInSeen(tokenPath);
    const running = lookup();
    writeFileSync(tokenPath, token("own", "refreshed by the lookup"));
    expect(await reads()).toBe(true);
    noteAntigravitySignInRequired(tokenPath, runtime, seen);
    running.watch.refuse();
    expect(await reads()).toBe(false);
    await running.end();
    expect(await reads()).toBe(false);
    restart();
    expect(await reads()).toBe(false);
  });

  it("does not let a turn that started on a refresh not stored yet vouch for another sign-in's token", async () => {
    const { tokenPath, reads, running, refuse } = refusedLookup("own-only-turn");
    expect(await reads()).toBe(true);
    let endTurn = () => {};
    watchAntigravityAccountRuntime(tokenPath, new Promise<void>((resolve) => { endTurn = resolve; }));
    refuse();
    await running.end();
    writeFileSync(tokenPath, token("another", "written during the turn"));
    expect(await reads()).toBe(false);
    endTurn();
    await settle();
    expect(await reads()).toBe(false);
  });

  it("signs in again after a refusal, and then keeps a refresh", async () => {
    const { id, baseDir, tokenPath, reads, running, refuse } = refusedLookup("refusal-then-sign-in");
    refuse();
    await running.end();
    await removeAntigravitySignIn(id, baseDir);
    signIn(tokenPath, token("new", "first"));
    writeFileSync(tokenPath, token("new", "refreshed"));
    expect(await reads()).toBe(true);
  });

  it("reads signed out after a crash and after a sign-out, even for the same Google sign-in", async () => {
    const crashed = signedIn("own-refresh-crash");
    writeFileSync(crashed.tokenPath, token("own", "refreshed"));
    crash();
    expect(await crashed.reads()).toBe(false);
    const left = signedIn("own-refresh-signed-out");
    await removeAntigravitySignIn(left.id, left.baseDir);
    writeFileSync(left.tokenPath, token("own", "refreshed"));
    expect(await left.reads()).toBe(false);
  });
});

describe("a token a runtime rewrites after the owner signed out", () => {
  /** An accepted sign-in, and two runtimes of the account that still run: the first one was refused. */
  function signedInWithLiveRuntimes(id: string) {
    const acct = account(id);
    const key = {};
    holdAntigravitySignIn(acct.tokenPath, key);
    writeFileSync(acct.tokenPath, '{"token":"first"}');
    confirmAntigravitySignIn(acct.tokenPath, {}, runtime, key);
    const exits: Array<() => void> = [];
    const watch = (refused: boolean) => {
      const exited = new Promise<void>((resolve) => { exits.push(resolve); });
      const watcher = watchAntigravityAccountRuntime(acct.tokenPath, exited);
      if (refused) watcher.refuse();
    };
    watch(true);
    watch(false);
    return { ...acct, exits };
  }
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  it("lets a new sign-in start once the runtimes have exited, and removes the leftover token", async () => {
    const { tokenPath, id, baseDir, exits } = signedInWithLiveRuntimes("rewrite-after-sign-out");
    await removeAntigravitySignIn(id, baseDir);
    writeFileSync(tokenPath, '{"token":"rewritten by the runtime"}');
    for (const exit of exits) exit();
    await settle();
    expect(stored(tokenPath).unaccepted).toHaveLength(1);
    expect(() => holdAntigravitySignIn(tokenPath, {})).not.toThrow();
    expect(existsSync(tokenPath)).toBe(false);
    expect(stored(tokenPath).unaccepted).toEqual([]);
  });

  it("keeps the token set aside while a runtime of the account still runs", async () => {
    const { tokenPath, id, baseDir, exits } = signedInWithLiveRuntimes("rewrite-runtime-alive");
    await removeAntigravitySignIn(id, baseDir);
    writeFileSync(tokenPath, '{"token":"rewritten by the runtime"}');
    exits[0]!();
    await settle();
    expect(() => holdAntigravitySignIn(tokenPath, {})).toThrowError(/nobody accepted/u);
    expect(existsSync(tokenPath)).toBe(true);
    exits[1]!();
    await settle();
    expect(() => holdAntigravitySignIn(tokenPath, {})).not.toThrow();
  });

  it("still refuses a token from a sign-in nobody accepted when the owner did not sign out", () => {
    const { tokenPath } = account("foreign-token");
    const key = {};
    holdAntigravitySignIn(tokenPath, key);
    writeFileSync(tokenPath, '{"token":"foreign"}');
    releaseAntigravitySignIn(tokenPath, key);
    expect(() => holdAntigravitySignIn(tokenPath, {})).toThrowError(/nobody accepted/u);
    expect(existsSync(tokenPath)).toBe(true);
  });
});

describe("a stored token when a sign-in begins", () => {
  const token = (refreshToken: string, access: string) => JSON.stringify({ client_id: "fixture", refresh_token: refreshToken, access });

  it.each([["a graceful restart", restart], ["a crash", crash]])("goes when it belongs to another sign-in than the accepted one, also after %s", async (_, ends) => {
    const { tokenPath, profile } = account("leftover");
    signIn(tokenPath, token("own", "first"));
    writeFileSync(tokenPath, token("another", "lookup"));
    ends();
    expect(await antigravityProfileAuthenticated(profile)).toBe(false);
    const key = {};
    holdAntigravitySignIn(tokenPath, key);
    expect(existsSync(tokenPath)).toBe(false);
    // The runtime confirms the sign-in and stores no token.
    confirmAntigravitySignIn(tokenPath, {}, runtime, key);
    expect(await antigravityProfileAuthenticated(profile, { ...runtime, version: "other" })).toBe(false);
    expect(await antigravityProfileAuthenticated(profile, runtime)).toBe(true);
  });

  it.each([
    ["the account's own refresh, stored before a crash", token("own", "first"), token("own", "refreshed")],
    ["a token that names no sign-in while the accepted one did not either", "{}", '{"fixture":"a refresh"}'],
  ])("stays and counts once the sign-in is accepted when it is %s", async (_, accepted, refreshed) => {
    const { tokenPath, profile } = account("own-refresh");
    signIn(tokenPath, accepted);
    writeFileSync(tokenPath, refreshed);
    crash();
    expect(await antigravityProfileAuthenticated(profile)).toBe(false);
    const key = {};
    holdAntigravitySignIn(tokenPath, key);
    confirmAntigravitySignIn(tokenPath, {}, runtime, key);
    expect(readFileSync(tokenPath, "utf8")).toBe(refreshed);
    expect(await antigravityProfileAuthenticated(profile)).toBe(true);
  });

  it.each([["the same run", () => {}], ["a restart", restart], ["a crash", crash]])("goes when it was written after a sign-out, also of the same sign-in, in %s", async (_, ends) => {
    const { baseDir, tokenPath, id } = account("after-sign-out");
    signIn(tokenPath, token("own", "first"));
    await removeAntigravitySignIn(id, baseDir);
    writeFileSync(tokenPath, token("own", "written by a late lookup"));
    ends();
    const key = {};
    holdAntigravitySignIn(tokenPath, key);
    expect(existsSync(tokenPath)).toBe(false);
    writeFileSync(tokenPath, token("next", "first"));
    confirmAntigravitySignIn(tokenPath, {}, runtime, key);
    expect(stored(tokenPath)).not.toHaveProperty("signedOut");
  });

  it("stays when a turn that still runs stored it, so a cancelled sign-in leaves the account signed in", async () => {
    const { tokenPath, profile } = account("turn-refreshed");
    signIn(tokenPath, token("own", "first"));
    watchAntigravityAccountRuntime(tokenPath, new Promise<void>(() => {}));
    writeFileSync(tokenPath, token("rotated", "by the turn"));
    const key = {};
    holdAntigravitySignIn(tokenPath, key);
    releaseAntigravitySignIn(tokenPath, key);
    expect(await antigravityProfileAuthenticated(profile)).toBe(true);
  });

  it("stays when the state on disk is from before the sign-in's name was recorded and it is not the accepted token", async () => {
    const { tokenPath } = account("old-state");
    writeFileSync(tokenPath, token("unknown", "first"));
    writeSignInState(tokenPath, state({ accepted: "another" }));
    holdAntigravitySignIn(tokenPath, {});
    expect(existsSync(tokenPath)).toBe(true);
  });

  it("keeps the earlier sign-in's name when the new one cannot be stored", () => {
    const { tokenPath } = account("not-stored");
    signIn(tokenPath, token("own", "first"));
    const { grant } = stored(tokenPath);
    const key = {};
    holdAntigravitySignIn(tokenPath, key);
    writeFileSync(tokenPath, token("next", "first"));
    failing("write");
    expect(() => confirmAntigravitySignIn(tokenPath, {}, runtime, key)).toThrowError(/could not be saved/u);
    recoverStorage();
    finishAntigravityRun();
    expect(stored(tokenPath)).toMatchObject({ grant });
  });

  it("keeps the name of the last sign-in, and no token, on disk through a refusal", () => {
    const { tokenPath } = account("refused-grant");
    signIn(tokenPath, token("own", "first"));
    const { grant } = stored(tokenPath);
    expect(grant).toMatch(/^[0-9a-f]{64}$/u);
    noteAntigravitySignInRequired(tokenPath, runtime);
    expect(stored(tokenPath)).toMatchObject({ accepted: null, grant });
  });

  it("waits until every model lookup of the account has stopped, and no lookup starts while it is under way", async () => {
    const { tokenPath } = account("lookup-and-sign-in");
    signIn(tokenPath, token("own", "first"));
    let exit = () => {};
    const stop = vi.fn();
    trackAntigravityLookup(tokenPath, stop, new Promise<void>((resolve) => { exit = resolve; }));
    expect(() => holdAntigravitySignIn(tokenPath, {})).toThrowError(/still reads/u);
    expect(stop).not.toHaveBeenCalled();
    await antigravityProfileFree(tokenPath, 10);
    expect(stop).toHaveBeenCalled();
    expect(() => holdAntigravitySignIn(tokenPath, {})).toThrowError(/still reads/u);
    exit();
    await antigravityProfileFree(tokenPath, 1_000);
    assertAntigravityLookupMayStart(tokenPath);
    const key = {};
    holdAntigravitySignIn(tokenPath, key);
    expect(() => assertAntigravityLookupMayStart(tokenPath)).toThrowError(/under way/u);
    releaseAntigravitySignIn(tokenPath, key);
    assertAntigravityLookupMayStart(tokenPath);
  });
});
