// The copy between two sides in one process, without a real export: what gets lost on the way, and who may send.
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";

import { createWorkspaceBackup } from "../workspace-backup.ts";
import { PublicError } from "../public-error.ts";
import { createCloneMove } from "./clone-move.ts";
import { createIncomingCopy, type IncomingCopyDeps } from "./incoming.ts";
import { newIdentityKey, signOffer } from "./messages.ts";
import { type Answer, createOutgoingCopy } from "./outgoing.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function installation(name: string) {
  const dataDir = mkdtempSync(join(tmpdir(), "clone-copy-"));
  dirs.push(dataDir);
  writeFileSync(join(dataDir, "environment-id"), name);
  return { dataDir, move: createCloneMove({ dataDir, installation: name }) };
}
const SIZE = 9 * 1024 ** 2;

function pair() {
  const old = installation("old"), fresh = installation("new");
  const { operation } = old.move.source.reserve(fresh.move.identity());
  const staged = fresh.move.target.stage({ operation, source: old.move.identity(), expiresAt: Date.now() + 60_000, busy: () => false });
  old.move.source.freeze(operation, { staged, busy: () => false, automations: () => [] });
  const deps: IncomingCopyDeps = { dataDir: fresh.dataDir, version: "1.0.0", move: fresh.move, restored: () => null, exclusive: (work) => work(), restart: () => {}, freeBytes: () => 1e12, log: () => {} };
  const state = { incoming: createIncomingCopy(deps), parts: 0, exports: 0, removed: 0, asked: [] as string[], installs: 0, onCall: (_step: string): Answer | null => null };
  const file = join(old.dataDir, "export"), bytes = randomBytes(SIZE);
  writeFileSync(file, bytes);
  const answered = async (work: () => unknown): Promise<Answer> => {
    try { return { got: "answer", body: await work() }; } catch (error) {
      return error instanceof PublicError ? { got: "refusal", said: error.message, status: error.status } : { got: "nothing" };
    }
  };
  const outgoing = createOutgoingCopy({
    move: old.move, log: () => {}, pause: () => new Promise((done) => { setImmediate(done); }),
    exportData: async () => { state.exports += 1; return { path: file, bytes: SIZE, sha256: createHash("sha256").update(bytes).digest("hex") }; },
    removeExport: () => { state.removed += 1; },
    call: async (_address, step, body, options) => {
      const name = step.split("?")[0]!, sent = body as { offer: unknown; confirmation: unknown };
      state.asked.push(name);
      const early = state.onCall(name);
      if (early) return early;
      return answered(() => {
        switch (name) {
          case "status": { const at = fresh.move.target.state(operation); return { state: at, ...(at === "staged" ? { copy: state.installs > 0 ? { step: "checking" } : state.incoming.view(operation) } : {}) }; }
          case "offer": return state.incoming.offer(operation, sent.offer);
          case "part": state.parts += 1; return state.incoming.part(operation, options!.part!.token, Number(new URLSearchParams(step.split("?")[1]).get("offset")), Readable.from([options!.part!.bytes]));
          case "install": state.installs += 1; return { step: "checking" };
          default: fresh.move.target.commit(operation, sent.confirmation, () => true); return { state: fresh.move.target.state(operation) };
        }
      });
    },
  });
  return { old, fresh, operation, state, outgoing, bytes, deps, uploads: () => readdirSync(join(fresh.dataDir, ".backups", "uploads")) };
}

it("sends the whole file through lost parts and a new server that starts again", async () => {
  const { outgoing, operation, state, bytes, deps, fresh, old } = pair();
  let lost = 0;
  state.onCall = (step) => {
    if (step === "part" && state.parts === 1 && lost++ === 0) { state.incoming = createIncomingCopy(deps); return { got: "nothing" }; }
    return step === "part" && lost === 2 && lost++ === 2 ? { got: "nothing" } : null;
  };
  outgoing.start(operation, "https://new.example.com");
  await vi.waitFor(() => { expect(state.installs).toBeGreaterThan(0); }, 10_000);
  expect(readFileSync(join(fresh.dataDir, ".backups", "uploads", `${operation}.seirabackup`)).equals(bytes)).toBe(true);
  expect(state.exports, "it exported again").toBe(1);
  expect(state.asked).not.toContain("commit");
  // The data is in place: only now does the word go out that lets the new server start.
  fresh.move.target.copying(operation, { restore: crypto.randomUUID(), freeze: old.move.source.confirmation(operation).freeze! });
  state.onCall = (step) => step === "status" && fresh.move.target.state(operation) === "staged" ? { got: "answer", body: { state: "staged", copy: { step: "done" } } } : null;
  const removed = state.removed;
  await vi.waitFor(() => { expect(state.removed).toBe(removed + 1); }, 10_000);
  expect([fresh.move.target.state(operation), old.move.held(), fresh.move.held()]).toEqual(["committed", true, false]);
  expect(old.move.source.current()).toMatchObject({ state: "frozen", committed: true });
});

it("stops at what a person must see to, and goes on when it is asked again", async () => {
  const { outgoing, operation, state, deps } = pair();
  state.incoming = createIncomingCopy({ ...deps, freeBytes: () => 10 });
  outgoing.start(operation, "https://new.example.com");
  await vi.waitFor(() => { expect(outgoing.view()).toMatchObject({ running: false, problem: expect.stringContaining("disk is too full") }); });
  state.incoming = createIncomingCopy(deps);
  outgoing.start(operation, "https://new.example.com");
  await vi.waitFor(() => { expect(state.installs).toBeGreaterThan(0); }, 10_000);
  expect([outgoing.view().problem, state.exports]).toEqual([null, 1]);
  const removed = state.removed;
  outgoing.stop(operation);
  expect(state.removed).toBe(removed + 1);
});

it("stops a compressed copy that has no room to be unpacked, as soon as its start tells the size", async () => {
  const { outgoing, operation, state, bytes, deps, old, uploads } = pair();
  const GIB = 1024 ** 3;
  bytes.write("SEIRA-WORKSPACE-2\n\x01", "latin1");
  bytes.writeBigUInt64BE(BigInt(8 * GIB), 19);
  writeFileSync(join(old.dataDir, "export"), bytes);
  state.incoming = createIncomingCopy({ ...deps, freeBytes: () => 16 * GIB });
  outgoing.start(operation, "https://new.example.com");
  await vi.waitFor(() => { expect(outgoing.view()).toMatchObject({ running: false, problem: expect.stringMatching(/The new server says: .*disk is too full: the copy needs about 17 GB/) }); });
  // The old server hears of it when its next part is refused.
  expect([state.parts, state.installs, uploads()]).toEqual([2, 0, []]);
  state.incoming = createIncomingCopy({ ...deps, freeBytes: () => 17 * GIB });
  outgoing.start(operation, "https://new.example.com");
  await vi.waitFor(() => { expect(state.installs).toBeGreaterThan(0); }, 10_000);
});

it("doesn't take another's answer to the commit for the new server's word", async () => {
  const { old, operation, outgoing, state } = pair();
  let commits = 0;
  state.onCall = (step) => step === "status" ? { got: "answer", body: { state: commits > 2 ? "committed" : "staged", copy: { step: "done" } } }
    : step === "commit" ? { got: "answer", body: (commits += 1) && {} } : null;
  outgoing.start(operation, "https://new.example.com");
  await vi.waitFor(() => { expect(old.move.source.current()).toMatchObject({ committed: true }); });
  expect(commits).toBe(3);
});

it("leaves files out only when the owner says so, and offers it only for files that may stay behind", async () => {
  const { old, operation } = pair();
  const tries: boolean[] = [];
  let failure: Error = Object.assign(new Error("- Cannot read file: a.txt"), { onlySkippable: true });
  const outgoing = createOutgoingCopy({
    move: old.move, log: () => {}, removeExport: () => {}, exportData: async (_operation, _password, _signal, leaveOut) => { tries.push(leaveOut); throw failure; },
    call: async () => ({ got: "answer", body: { state: "staged", copy: { step: "none" } } }),
  });
  const ends = () => vi.waitFor(() => { expect(outgoing.view().running).toBe(false); });
  outgoing.start(operation, "https://new.example.com");
  await ends();
  expect(outgoing.view()).toMatchObject({ canLeaveOut: true, problem: expect.stringContaining("a.txt") });
  failure = new Error("- Protected path: auth.json");
  outgoing.start(operation, "https://new.example.com", true);
  expect(outgoing.view()).toMatchObject({ canLeaveOut: false, problem: null });
  await ends();
  expect(outgoing.view()).toMatchObject({ canLeaveOut: false, problem: expect.stringContaining("Protected") });
  expect(tries).toEqual([false, true]);
});

it("sends nothing more after an undo, though the export ends later", async () => {
  const { old, operation } = pair();
  let ready!: (made: { path: string; bytes: number; sha256: string }) => void, removed = 0;
  const asked: string[] = [];
  const outgoing = createOutgoingCopy({
    move: old.move, removeExport: () => { removed += 1; }, exportData: () => new Promise((done) => { ready = done; }),
    call: async (_address, step) => { asked.push(step); return { got: "answer", body: { state: "staged", copy: { step: "none" } } }; },
  });
  outgoing.start(operation, "https://new.example.com");
  await vi.waitFor(() => { expect(ready).toBeDefined(); });
  outgoing.stop(operation);
  const before = removed;
  ready({ path: join(old.dataDir, "export"), bytes: 1, sha256: "" });
  await vi.waitFor(() => { expect(removed).toBe(before + 1); });
  expect(asked).toEqual(["status"]);
});

it("takes the data only from the old server, in order, and never more than it said", async () => {
  const { old, operation, state, fresh, uploads } = pair();
  const token = "t".repeat(43), offer = { bytes: 10, sha256: "0".repeat(64), password: "p".repeat(43), token };
  const signed = old.move.source.offer(operation, offer);
  const parties = { operation, source: old.move.identity(), target: fresh.move.identity() };
  for (const wrong of [{}, { ...signed, offer: { ...offer, token: "u".repeat(43) } }, { ...signed, freeze: crypto.randomUUID() }, signOffer(parties, signed.freeze, offer, newIdentityKey().secret)]) {
    expect(() => state.incoming.offer(operation, wrong)).toThrow("doesn't belong");
  }
  const part = (at: number, text: string, with_ = token) => state.incoming.part(operation, with_, at, Readable.from([Buffer.from(text)]));
  await expect(part(0, "early")).rejects.toThrow("doesn't wait");
  expect(state.incoming.offer(operation, signed)).toEqual({ step: "receiving", received: 0 });
  await expect(part(0, "01234", "u".repeat(43))).rejects.toThrow("doesn't wait");
  await expect(part(0, "")).resolves.toMatchObject({ received: 0 });
  await expect(part(0, "0123456789+")).rejects.toThrow("out of step");
  expect(await part(0, "01234")).toEqual({ step: "receiving", received: 5 });
  await expect(part(0, "01234")).rejects.toThrow("out of step");
  expect(() => state.incoming.install(operation, signed)).toThrow("out of step");
  expect(await part(5, "56789")).toEqual({ step: "receiving", received: 10 });
  state.incoming.install(operation, signed);
  await vi.waitFor(() => { expect(state.incoming.view(operation)).toMatchObject({ step: "failed", problem: expect.stringContaining("isn't what the old server sent") }); });
  expect([uploads(), state.incoming.here(operation)]).toEqual([[], false]);

  state.incoming.offer(operation, old.move.source.offer(operation, { ...offer, token: "v".repeat(43) }));
  fresh.move.target.expire(operation);
  await expect(part(0, "01234", "v".repeat(43))).rejects.toThrow("doesn't wait");
  expect(() => state.incoming.offer(operation, signed)).toThrow("too long");
});

it("stops when the new server gets all of it and loses it again and again", async () => {
  const { outgoing, operation, state, deps } = pair();
  let installs = 0;
  state.onCall = (step) => {
    if (step !== "install") return null;
    installs += 1;
    state.incoming = createIncomingCopy(deps);
    return { got: "answer", body: { step: "checking" } };
  };
  outgoing.start(operation, "https://new.example.com");
  await vi.waitFor(() => { expect(outgoing.view()).toMatchObject({ running: false, problem: expect.stringContaining("lost it again each time") }); }, 20_000);
  expect([installs, state.exports]).toEqual([3, 1]);
}, 30_000);

it("keeps the names of files out of the log, and tells the owner which one is in the way", async () => {
  const { old, operation } = pair();
  const said: string[] = [];
  let error = new Error("Cannot read file: work/EXPENSES: salary.xlsx");
  const outgoing = createOutgoingCopy({
    move: old.move, log: (line) => { said.push(line); }, removeExport: () => {}, exportData: async () => { throw error; },
    call: async () => ({ got: "answer", body: { state: "staged", copy: { step: "none" } } }),
  });
  outgoing.start(operation, "https://new.example.com");
  await vi.waitFor(() => { expect(outgoing.view().problem).toContain("work/EXPENSES: salary.xlsx"); });
  error = new Error("ENOSPC: no space left on device, open '/srv/work/salary.xlsx'");
  await vi.waitFor(() => { expect(outgoing.view().running).toBe(false); });
  outgoing.start(operation, "https://new.example.com");
  await vi.waitFor(() => { expect(outgoing.view().problem).toBe("This server couldn't make the copy of its data: the disk is full"); });
  expect(said).toHaveLength(2);
  expect(said.join()).not.toMatch(/salary|EXPENSES/u);
});

it("signs nothing that lets the new server start once the undo is asked for, not even after a restart", () => {
  const { old, operation } = pair();
  old.move.source.undo(operation);
  const again = createCloneMove({ dataDir: old.dataDir, installation: "old" });
  expect(() => again.source.confirmation(operation)).toThrow("no longer possible");
  expect(() => again.source.freeze(operation, { staged: null, busy: () => false, automations: () => [] })).toThrow("no longer possible");
  expect(again.source.undo(operation).kind).toBe("undo");
});

it("ends an export at once when it is given up, and leaves nothing of it", async () => {
  const { old, operation } = pair();
  writeFileSync(join(old.dataDir, "large"), randomBytes(32 * 1024 ** 2));
  const stop = new AbortController();
  const made = createWorkspaceBackup(old.dataDir, { password: "p".repeat(43) }, { jobId: operation, signal: stop.signal });
  await vi.waitFor(() => { expect(readdirSync(join(old.dataDir, ".backups"))).toContain(operation); }, 10_000);
  stop.abort();
  await expect(made).rejects.toThrow("stopped before completing");
  expect(readdirSync(join(old.dataDir, ".backups"))).toEqual([]);
});

it("removes a finished export that the new server never got to hear of, and waits when a proxy asks it to", async () => {
  const { outgoing, operation, state } = pair();
  let slow = true;
  state.onCall = (step) => {
    if (step === "status" && slow) { slow = false; return { got: "refusal", said: "Too many requests", status: 429 }; }
    return step === "offer" ? { got: "nothing" } : null;
  };
  outgoing.start(operation, "https://new.example.com");
  await vi.waitFor(() => { expect(state.asked).toContain("offer"); });
  const removed = state.removed;
  outgoing.stop(operation);
  expect(state.removed).toBe(removed + 1);
});
