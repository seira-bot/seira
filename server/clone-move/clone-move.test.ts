import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { DATA_FORMAT_FILE, dataFormatHeld, holdDataFormat } from "../data-format.ts";
import { cleanUpEndedClone } from "./clean-up.ts";
import { type CloneDrain, type CloneMove, createCloneMove, STAGE_MAX_MS } from "./clone-move.ts";
import { commitWithData } from "../testing/clone-copy.ts";
import { newIdentityKey, signMessage } from "./messages.ts";
import { CLONE_MOVE_FILE, writeCloneRecord } from "./record.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const secretOf = (side: { dataDir: string }): string => JSON.parse(readFileSync(join(side.dataDir, CLONE_MOVE_FILE), "utf8")).self.secret;

/** One synthetic installation whose server can restart on the same data folder. */
function installation(name: string) {
  const dataDir = mkdtempSync(join(tmpdir(), `clone-${name}-`));
  dirs.push(dataDir);
  writeFileSync(join(dataDir, "environment-id"), `${name}\n`);
  const clock = { now: 1_000_000 };
  const open = (write?: typeof writeCloneRecord) => createCloneMove({ dataDir, installation: name, now: () => clock.now, drainMs: 200, ...(write ? { write } : {}) });
  const side = { dataDir, clock, move: open(), restart: (write?: typeof writeCloneRecord) => { side.move = open(write); return side.move; } };
  return side;
}
type Side = ReturnType<typeof installation>;

const calm: CloneDrain = { stop: async () => {}, idle: () => true };
const quietly = { busy: () => false, automations: () => ["routine:daily", "webhook:orders"] };
const freeze = (source: Side, target: Side, operation: string) => source.move.source.freeze(operation, { ...quietly, staged: target.move.target.staged(operation) });
const confirmAgain = (source: Side, operation: string) => source.move.source.freeze(operation, { ...quietly, staged: null });
const partiesOf = ({ source, target, operation }: { source: Side; target: Side; operation: string }) => ({ operation, source: source.move.identity(), target: target.move.identity() });
const runs = (move: CloneMove) => {
  try { move.enter()(); return true; } catch { return false; }
};

function staged() {
  const source = installation("old"), target = installation("new");
  const { operation } = source.move.source.reserve(target.move.identity());
  stage(target, source, operation);
  return { source, target, operation };
}
function stage(target: Side, source: Side, operation: string) {
  return target.move.target.stage({ operation, source: source.move.identity(), expiresAt: target.clock.now + 60_000, busy: () => false });
}
/** The target's clone is over, and its next start removed what it brought. */
function ended(target: Side, operation: string) {
  expect(target.move.target.expire(operation)).toBe(true);
  cleanUpEndedClone(target.dataDir, { now: target.clock.now });
  target.restart();
}
function committed() {
  const pair = staged();
  commitWithData(pair.target.move, pair.operation, freeze(pair.source, pair.target, pair.operation));
  return pair;
}

describe("cutover", () => {
  it("runs work on one side only, before and after the target starts", () => {
    const { source, target, operation } = staged();
    expect([runs(source.move), runs(target.move)]).toEqual([true, false]);
    const confirmation = freeze(source, target, operation);
    expect([runs(source.move), runs(target.move)]).toEqual([false, false]);
    commitWithData(target.move, operation, confirmation);
    expect([runs(source.move), runs(target.move)]).toEqual([false, true]);
    expect([runs(source.restart()), runs(target.restart())]).toEqual([false, true]);
  });

  it("refuses to freeze a busy source and leaves it working", () => {
    const { source, target, operation } = staged();
    const end = source.move.enter();
    expect(() => freeze(source, target, operation)).toThrow("still working");
    end();
    expect(() => source.move.source.freeze(operation, { ...quietly, staged: target.move.target.staged(operation), busy: () => true })).toThrow("still working");
    expect(source.move.source.state(operation)).toBe("reserved");
    expect(runs(source.move)).toBe(true);
  });

  it("has the freeze on disk before it answers the confirmation", () => {
    const { source, target, operation } = staged();
    source.restart(() => { throw new Error("disk full"); });
    expect(() => freeze(source, target, operation)).toThrow("disk full");
    expect(runs(source.move)).toBe(true);
    expect(dataFormatHeld(source.dataDir)).toBe(false);
    expect(source.restart().source.state(operation)).toBe("reserved");
  });

  it("never starts the target when its commit can't be written", () => {
    const { source, target, operation } = staged();
    const confirmation = freeze(source, target, operation);
    target.move.target.copying(operation, { restore: crypto.randomUUID(), freeze: confirmation.freeze! });
    target.restart(() => { throw new Error("disk full"); });
    expect(() => target.move.target.commit(operation, confirmation, () => true)).toThrow("disk full");
    expect(runs(target.move)).toBe(false);
    expect(runs(target.restart())).toBe(false);
  });

  it("answers the same confirmation and commits once when a reply is lost", () => {
    const { source, target, operation } = staged();
    const first = freeze(source, target, operation);
    const again = source.restart().source.freeze(operation, { staged: null, busy: () => true, automations: () => [] });
    expect(again).toEqual(first);
    commitWithData(target.move, operation, first);
    target.restart().target.commit(operation, again, () => false);
    expect(target.move.target.state(operation)).toBe("committed");
  });

  it("allows one pending clone for each source and each target", () => {
    const { source, target, operation } = staged();
    const third = installation("third");
    expect(() => source.move.source.reserve(third.move.identity())).toThrow("already takes part");
    expect(() => stage(target, third, crypto.randomUUID())).toThrow("already takes part");
    source.move.source.cancel(operation);
    expect(source.move.source.reserve(third.move.identity()).operation).not.toBe(operation);
  });

  it("refuses itself, a key that is no Ed25519 key, a stage that never ends and a used operation", () => {
    const { source, target, operation } = staged();
    const third = installation("third");
    expect(() => third.move.source.reserve(third.move.identity())).toThrow("to itself");
    expect(() => third.move.source.reserve({ installation: "x", key: "A".repeat(60) })).toThrow("doesn't belong");
    expect(() => third.move.target.stage({ operation, source: source.move.identity(), expiresAt: third.clock.now + STAGE_MAX_MS + 1, busy: () => false })).toThrow("no longer possible");
    expect(() => third.move.target.stage({ operation, source: source.move.identity(), expiresAt: third.clock.now + 1, busy: () => true })).toThrow("still working");
    expect(target.move.target.expire(operation)).toBe(true);
    expect(() => stage(target, source, operation)).toThrow("isn't removed yet");
    ended(target, operation);
    expect(() => stage(target, source, operation)).toThrow("no longer possible");
  });
});

describe("a confirmation or a proof that doesn't fit", () => {
  it("doesn't start a target on another operation's, another target's, or a forged confirmation", () => {
    const { source, target, operation } = staged();
    const other = committed();
    const parties = partiesOf({ source, target, operation });
    const forged = signMessage("frozen", parties, crypto.randomUUID(), newIdentityKey().secret);
    for (const wrong of [undefined, {}, forged, confirmAgain(other.source, other.operation), { ...confirmAgain(other.source, other.operation), operation }]) {
      expect(() => target.move.target.commit(operation, wrong, () => true)).toThrow("doesn't belong");
    }
    const frozen = freeze(source, target, operation);
    expect(() => target.move.target.commit(operation, { ...frozen, freeze: crypto.randomUUID() }, () => true)).toThrow("doesn't belong");
    expect(() => target.move.target.commit(operation, source.move.source.undo(operation), () => true)).toThrow("doesn't belong");
    expect(runs(target.move)).toBe(false);
  });

  it("keeps the source frozen on another target's proof, its own messages and a proof of another freeze", async () => {
    const { source, operation } = committed();
    const other = committed();
    const foreign = await other.target.move.target.revoke(other.operation, other.source.move.source.undo(other.operation), calm);
    for (const wrong of [null, foreign, { ...foreign, operation }, source.move.source.undo(operation), { ...source.move.source.undo(operation), kind: "stopped" }]) {
      expect(() => source.move.source.resume(operation, wrong)).toThrow("doesn't belong");
    }
    expect(runs(source.move)).toBe(false);
  });

  it("doesn't stop a target on a request that its source didn't sign", async () => {
    const { source, target, operation } = committed();
    const parties = partiesOf({ source, target, operation });
    const forged = signMessage("undo", parties, crypto.randomUUID(), newIdentityKey().secret);
    await expect(target.move.target.revoke(operation, forged, calm)).rejects.toThrow("doesn't belong");
    await expect(target.move.target.revoke(operation, confirmAgain(source, operation), calm)).rejects.toThrow("doesn't belong");
    expect(runs(target.move)).toBe(true);
  });
});

describe("a well-signed message about something else", () => {
  it("doesn't freeze a source whose target never staged, so an undo always has someone to answer it", () => {
    const { source, target, operation } = committed();
    const back = target.move.source.reserve(source.move.identity());
    expect(() => stage(source, target, back.operation)).toThrow("already takes part");
    for (const said of [undefined, {}, confirmAgain(source, operation)]) {
      expect(() => target.move.source.freeze(back.operation, { ...quietly, staged: said })).toThrow("doesn't belong");
    }
    expect(runs(target.move)).toBe(true);
  });

  it("refuses a proof of another freeze", () => {
    const pair = committed();
    const wrong = signMessage("stopped", partiesOf(pair), crypto.randomUUID(), secretOf(pair.target));
    expect(() => pair.source.move.source.resume(pair.operation, wrong)).toThrow("doesn't belong");
    expect(runs(pair.source.move)).toBe(false);
  });

  it("refuses an undo and a second commit of another freeze", async () => {
    const pair = committed();
    const secret = secretOf(pair.source);
    await expect(pair.target.move.target.revoke(pair.operation, signMessage("undo", partiesOf(pair), crypto.randomUUID(), secret), calm)).rejects.toThrow("doesn't belong");
    expect(() => pair.target.move.target.commit(pair.operation, signMessage("frozen", partiesOf(pair), crypto.randomUUID(), secret), () => true)).toThrow("no longer possible");
    expect(runs(pair.target.move)).toBe(true);
  });

  it("refuses a freeze that names none", () => {
    const pair = staged();
    expect(() => pair.target.move.target.commit(pair.operation, signMessage("frozen", partiesOf(pair), null, secretOf(pair.source)), () => true)).toThrow("doesn't belong");
  });
});

describe("undo", () => {
  it("brings back exactly the automations that were on, and only after they are back does the source work", async () => {
    const { source, target, operation } = committed();
    const proof = await target.move.target.revoke(operation, source.move.source.undo(operation), calm);
    expect(source.move.source.resume(operation, proof)).toEqual(["routine:daily", "webhook:orders"]);
    expect(runs(source.move)).toBe(false);
    expect(source.restart().unfinished()).toEqual({ operation, step: "resuming", automations: ["routine:daily", "webhook:orders"] });
    expect(source.move.source.resume(operation, proof)).toEqual(["routine:daily", "webhook:orders"]);
    source.move.source.resumed(operation);
    expect([runs(source.move), runs(target.move)]).toEqual([true, false]);
    expect([runs(source.restart()), runs(target.restart())]).toEqual([true, false]);
  });

  it("drains a start that came before the undo and refuses one that came after", async () => {
    const { source, target, operation } = committed();
    const end = target.move.enter();
    let proven = false;
    const proof = target.move.target.revoke(operation, source.move.source.undo(operation), calm).then((said) => { proven = true; return said; });
    expect(runs(target.move)).toBe(false);
    await new Promise((done) => setTimeout(done, 20));
    expect(proven).toBe(false);
    expect(target.move.target.state(operation)).toBe("revoking");
    end();
    end();
    source.move.source.resume(operation, await proof);
    expect(runs(target.move)).toBe(false);
    expect(runs(target.restart())).toBe(false);
  });

  it("waits for every job, also when one of them is ended twice, and gives up in time", async () => {
    const { source, target, operation } = committed();
    const request = source.move.source.undo(operation);
    const first = target.move.enter(), second = target.move.enter();
    first();
    first();
    await expect(target.move.target.revoke(operation, request, calm)).rejects.toThrow("still working");
    expect(target.move.target.state(operation)).toBe("revoking");
    second();
    expect((await target.move.target.revoke(operation, request, calm)).kind).toBe("stopped");
  });

  it("gives no proof while work that this process doesn't count still runs, and finishes after a restart", async () => {
    const { source, target, operation } = committed();
    const request = source.move.source.undo(operation);
    await expect(target.move.target.revoke(operation, request, { ...calm, idle: () => false })).rejects.toThrow("still working");
    await expect(target.move.target.revoke(operation, request, { ...calm, stop: async () => { throw new Error("no answer"); } })).rejects.toThrow("no answer");
    target.restart();
    expect(target.move.unfinished()).toEqual({ operation, step: "revoking" });
    expect(runs(target.move)).toBe(false);
    const proof = await target.move.target.finishRevoking(operation, calm);
    expect(await target.restart().target.revoke(operation, request, calm)).toEqual(proof);
    expect(source.move.source.resume(operation, proof)).toHaveLength(2);
  });

  it("won't finish a revocation that nobody asked for", async () => {
    const { target, operation } = committed();
    await expect(target.move.target.finishRevoking(operation, calm)).rejects.toThrow("no longer possible");
    expect(runs(target.move)).toBe(true);
  });

  it("rejects a delayed activation after the undo, also after a restart", async () => {
    const { source, target, operation } = staged();
    const confirmation = freeze(source, target, operation);
    const proof = await target.move.target.revoke(operation, source.move.source.undo(operation), calm);
    source.move.source.resume(operation, proof);
    source.move.source.resumed(operation);
    expect(() => target.move.target.commit(operation, confirmation, () => true)).toThrow("too long");
    expect(() => target.restart().target.commit(operation, confirmation, () => true)).toThrow("too long");
    expect([runs(source.move), runs(target.move)]).toEqual([true, false]);
  });

  it("keeps the source frozen without a proof, for any time and across restarts", () => {
    const { source, operation } = committed();
    source.move.source.undo(operation);
    source.clock.now += 365 * 24 * 60 * 60_000;
    expect(runs(source.restart())).toBe(false);
    expect(() => source.move.source.cancel(operation)).toThrow("no longer possible");
    expect(() => source.move.source.resumed(operation)).toThrow("no longer possible");
  });

  it("refuses when this copy was cloned on, until that clone is undone", async () => {
    const { source, target, operation } = committed();
    const third = installation("third");
    const next = target.move.source.reserve(third.move.identity());
    stage(third, target, next.operation);
    commitWithData(third.move, next.operation, freeze(target, third, next.operation));
    const request = source.move.source.undo(operation);
    await expect(target.move.target.revoke(operation, request, calm)).rejects.toThrow("cloned on");
    expect([runs(source.move), runs(target.move), runs(third.move)]).toEqual([false, false, true]);
    target.move.source.resume(next.operation, await third.move.target.revoke(next.operation, target.move.source.undo(next.operation), calm));
    target.move.source.resumed(next.operation);
    source.move.source.resume(operation, await target.move.target.revoke(operation, request, calm));
    source.move.source.resumed(operation);
    expect([runs(source.move), runs(target.move), runs(third.move)]).toEqual([true, false, false]);
  });

  it("won't clone on a copy whose own clone was undone in between", async () => {
    const { source, target, operation } = committed();
    const next = target.move.source.reserve(installation("third").move.identity());
    await target.move.target.revoke(operation, source.move.source.undo(operation), calm);
    expect(() => target.move.source.freeze(next.operation, { ...quietly, staged: null })).toThrow("no longer possible");
  });
});

describe("commit or expire", () => {
  it("refuses a commit once the time is over, though no timer ran", () => {
    const { source, target, operation } = staged();
    const confirmation = freeze(source, target, operation);
    target.clock.now += 60_000;
    expect(() => target.move.target.commit(operation, confirmation, () => true)).toThrow("too long");
    expect(target.restart().target.state(operation)).toBe("expired");
  });

  it("lets only the first of the two win", () => {
    const first = staged();
    const confirmation = freeze(first.source, first.target, first.operation);
    expect(first.target.move.target.expire(first.operation)).toBe(true);
    expect(() => first.target.move.target.commit(first.operation, confirmation, () => true)).toThrow("too long");
    const second = committed();
    expect(second.target.move.target.expire(second.operation)).toBe(false);
    expect(runs(second.target.restart())).toBe(true);
  });

  it("proves an expired clone never ran, also after another one was staged", async () => {
    const { source, target, operation } = staged();
    freeze(source, target, operation);
    ended(target, operation);
    const request = source.move.source.undo(operation);
    const proof = await target.move.target.revoke(operation, request, calm);
    const third = installation("third");
    stage(target, third, third.move.source.reserve(target.move.identity()).operation);
    expect(await target.restart().target.revoke(operation, request, calm)).toEqual(proof);
    source.move.source.resume(operation, proof);
    source.move.source.resumed(operation);
    expect([runs(source.move), runs(target.move)]).toEqual([true, false]);
  });
});

describe("an expired target", () => {
  it("still drains before it answers, and answers nothing once another clone was staged meanwhile", async () => {
    const { source, target, operation } = staged();
    freeze(source, target, operation);
    ended(target, operation);
    const request = source.move.source.undo(operation);
    await expect(target.move.target.revoke(operation, request, { ...calm, idle: () => false })).rejects.toThrow("still working");
    const third = installation("third");
    const stop = async () => { stage(target, third, third.move.source.reserve(target.move.identity()).operation); };
    await expect(target.move.target.revoke(operation, request, { ...calm, stop })).rejects.toThrow("doesn't know");
  });

  it("answers an earlier clone only on its own source's request", async () => {
    const pair = staged();
    ended(pair.target, pair.operation);
    const third = installation("third");
    stage(pair.target, third, third.move.source.reserve(pair.target.move.identity()).operation);
    const forged = signMessage("undo", partiesOf(pair), crypto.randomUUID(), secretOf(third));
    await expect(pair.target.move.target.revoke(pair.operation, forged, calm)).rejects.toThrow("doesn't belong");
  });
});

describe("who may take part", () => {
  it("won't reserve a clone from a copy that isn't in use", () => {
    const { target } = staged();
    expect(() => target.move.source.reserve(installation("third").move.identity())).toThrow("already takes part");
  });

  it("lets a server whose own clone was cancelled become a target", () => {
    const { source, operation } = staged();
    source.move.source.cancel(operation);
    const third = installation("third");
    expect(stage(source, third, third.move.source.reserve(source.move.identity()).operation).kind).toBe("staged");
    expect(runs(source.move)).toBe(false);
  });

  it("refuses an end of the stage that is over or no whole number, and its own key under another name", () => {
    const { source } = staged();
    const third = installation("third");
    for (const expiresAt of [third.clock.now, third.clock.now + 0.5, Number.NaN]) {
      expect(() => third.move.target.stage({ operation: crypto.randomUUID(), source: source.move.identity(), expiresAt, busy: () => false })).toThrow("no longer possible");
    }
    expect(() => third.move.source.reserve({ installation: "other", key: third.move.identity().key })).toThrow("to itself");
  });
});

describe("the record", () => {
  it("refuses to save what it couldn't read back, and the source works on", () => {
    const { source, target, operation } = staged();
    const wrong = { ...quietly, staged: target.move.target.staged(operation), automations: () => [""] };
    expect(() => source.move.source.freeze(operation, wrong)).toThrow();
    expect([runs(source.move), runs(source.restart())]).toEqual([true, true]);
    const long = `webhook:${"x".repeat(5_000)}`;
    source.move.source.freeze(operation, { ...wrong, automations: () => [long] });
    expect(source.restart().source.state(operation)).toBe("frozen");
  });

  it("runs nothing and signs nothing when a save may or may not be on disk", () => {
    const { source, target, operation } = staged();
    source.restart((path, record) => { writeCloneRecord(path, record); throw new Error("sync failed"); });
    expect(() => freeze(source, target, operation)).toThrow("sync failed");
    expect(runs(source.move)).toBe(false);
    expect(() => confirmAgain(source, operation)).toThrow("can't read its record");
    expect(confirmAgain({ ...source, move: source.restart() }, operation).kind).toBe("frozen");
  });

  it("runs nothing and changes nothing when it can't be read", () => {
    for (const damage of ["", "{}", "not json"]) {
      const { source, target, operation } = committed();
      for (const side of [source, target]) {
        writeFileSync(join(side.dataDir, CLONE_MOVE_FILE), damage);
        side.restart();
        expect(runs(side.move)).toBe(false);
        expect(() => side.move.identity()).toThrow("can't read its record");
        expect(readFileSync(join(side.dataDir, CLONE_MOVE_FILE), "utf8")).toBe(damage);
      }
      expect(() => source.move.source.cancel(operation)).toThrow("can't read its record");
    }
  });

  it("marks the data folder as held exactly while this server may not work, before the record says so", async () => {
    const { source, target, operation } = staged();
    const held = () => [source, target].map(({ dataDir }) => dataFormatHeld(dataDir));
    expect(held()).toEqual([false, true]);
    let atWrite: boolean | undefined;
    const watched = (side: Side) => side.restart((path, record) => { atWrite = dataFormatHeld(side.dataDir); writeCloneRecord(path, record); });
    watched(source);
    const confirmation = freeze(source, target, operation);
    expect(atWrite).toBe(true);
    watched(target);
    expect(held()).toEqual([true, true]);
    commitWithData(target.move, operation, confirmation);
    expect(atWrite).toBe(true);
    expect(held()).toEqual([true, false]);
    const proof = await target.move.target.revoke(operation, source.move.source.undo(operation), calm);
    source.move.source.resume(operation, proof);
    expect(held()).toEqual([true, true]);
    source.move.source.resumed(operation);
    expect(held()).toEqual([false, true]);
  });

  it("puts the mark right at a start", () => {
    const { source, target } = committed();
    rmSync(join(source.dataDir, DATA_FORMAT_FILE));
    holdDataFormat(target.dataDir, true, "1.0.0");
    source.restart();
    target.restart();
    expect([source, target].map(({ dataDir }) => dataFormatHeld(dataDir))).toEqual([true, false]);
    writeFileSync(join(target.dataDir, CLONE_MOVE_FILE), "");
    target.restart();
    expect(dataFormatHeld(target.dataDir)).toBe(true);
  });

  it("doesn't freeze when the data folder can't be marked", () => {
    const { source, target, operation } = staged();
    mkdirSync(join(source.dataDir, DATA_FORMAT_FILE));
    expect(() => freeze(source, target, operation)).toThrow();
    expect(source.move.source.state(operation)).toBe("reserved");
    expect(runs(source.move)).toBe(true);
  });

  it("runs nothing when a held server's record is gone", () => {
    const { source } = committed();
    rmSync(join(source.dataDir, CLONE_MOVE_FILE));
    expect(runs(source.restart())).toBe(false);
    expect(runs(source.restart())).toBe(false);
    expect(() => source.move.identity()).toThrow("can't read its record");
  });

  it("is refused by an installation it doesn't belong to", () => {
    const { target } = committed();
    const foreign = createCloneMove({ dataDir: target.dataDir, installation: "somebody-else" });
    expect(runs(foreign)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("is readable by its owner only", () => {
    const { target } = committed();
    expect(statSync(join(target.dataDir, CLONE_MOVE_FILE)).mode & 0o777).toBe(0o600);
  });

  it("isn't written by a server that never takes part, which works as before", () => {
    const side = installation("plain");
    expect(runs(side.move)).toBe(true);
    expect(side.move.unfinished()).toBeNull();
    expect(() => side.move.target.state(crypto.randomUUID())).toThrow("doesn't know");
    expect(() => readFileSync(join(side.dataDir, CLONE_MOVE_FILE))).toThrow("ENOENT");
  });
});

describe("work that runs only while this server may", () => {
  const schedule = (move: CloneMove) => {
    const log: string[] = [];
    move.whileFree(() => log.push("start"), () => log.push("stop"));
    return log;
  };

  it("stops at the freeze, stays off across a restart, and starts again only when the undo is finished", () => {
    const { source, target, operation } = staged();
    const before = schedule(source.move), held = schedule(target.move);
    commitWithData(target.move, operation, freeze(source, target, operation));
    expect([before, held]).toEqual([["start", "stop"], ["start"]]);
    const after = schedule(source.restart());
    expect(after).toEqual([]);
    return target.move.target.revoke(operation, source.move.source.undo(operation), calm).then((proof) => {
      expect(held).toEqual(["start", "stop"]);
      source.move.source.resume(operation, proof);
      expect(after).toEqual([]);
      source.move.source.resumed(operation);
      expect(after).toEqual(["start"]);
    });
  });

  it("stops when the record can no longer be trusted", () => {
    const { source, target, operation } = staged();
    source.restart((path, record) => { writeCloneRecord(path, record); throw new Error("not safe on disk"); });
    const log = schedule(source.move);
    expect(() => freeze(source, target, operation)).toThrow("not safe on disk");
    expect(log).toEqual(["start", "stop"]);
  });

  it("keeps the change when a schedule fails to stop", () => {
    const { source, target, operation } = staged();
    source.move.whileFree(() => {}, () => { throw new Error("stuck"); });
    const log = schedule(source.move);
    freeze(source, target, operation);
    expect(source.move.source.state(operation)).toBe("frozen");
    expect(log).toEqual(["start", "stop"]);
  });
});
