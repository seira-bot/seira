import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { cloudRequestSignature } from "./cloud-home.ts";
import { createOwnerHandoff, everyBotBoxed, OWNER_HANDOFF_FILE, OWNER_HANDOFF_KEY_FILE, startOwnerHandoff, type EveryBotBoxed } from "./owner-handoff.ts";
import { SessionRegistry } from "./sessions.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const ADDRESS = "https://studio.example.test";
const newKey = () => randomBytes(32).toString("base64url");
const undo: Array<() => unknown> = [];
afterEach(async () => { for (const step of undo.splice(0).reverse()) await step(); });

function world({ key = newKey(), boxed = "yes" as EveryBotBoxed, install = true } = {}) {
  // The sessions live elsewhere, so the data folder counts as new and the signed clock starts at once.
  const dataDir = mkdtempSync(join(tmpdir(), "seira-handoff-")), sessionsDir = mkdtempSync(join(tmpdir(), "seira-handoff-sessions-"));
  const state = { boxed, wall: 1_790_000_000_000, mono: 1_000, key };
  const lines: string[] = [];
  const now = () => state.wall, monoNow = () => state.mono;
  const sessions = new SessionRegistry({ file: join(sessionsDir, "sessions.json"), now });
  const write = (value: unknown, mode = 0o600) => { const path = join(dataDir, OWNER_HANDOFF_KEY_FILE); writeFileSync(path, JSON.stringify(value), { mode }); chmodSync(path, mode); };
  const record = (over: object = {}) => ({ version: 1, key: state.key, owner: { id: "acct_1234", email: "ada@example.test" }, address: ADDRESS, ...over });
  if (install) write(record());
  const clearOwner = vi.fn(() => "cleared" as "cleared" | "failed" | "fixed-list");
  const deps = () => ({ dataDir, sessions, clearOwner, boxed: () => state.boxed, log: (line: string) => void lines.push(line), now, monoNow, startedAt: state.wall, startedMono: state.mono });
  const make = () => {
    const handoff = createOwnerHandoff(deps());
    undo.push(handoff.stop);
    handoff.start();
    return handoff;
  };
  undo.push(() => removeTempDir(dataDir), () => removeTempDir(sessionsDir), () => sessions.close());
  const signed = (body: unknown = { purpose: "browser", ownerId: "acct_1234" }, over: { key?: string; at?: number; nonce?: string; origin?: string | null; source?: string; path?: string } = {}) => {
    const bytes = Buffer.from(typeof body === "string" ? body : JSON.stringify(body)), timestamp = String(Math.floor((over.at ?? state.wall) / 1000)), nonce = over.nonce ?? randomBytes(16).toString("base64url");
    return { timestamp, nonce, body: bytes, source: over.source ?? "203.0.113.7", origin: over.origin === undefined ? ADDRESS : over.origin,
      signature: `v1=${cloudRequestSignature(over.key ?? state.key, timestamp, nonce, "POST", over.path ?? "/api/cloud/pairing", bytes)}` };
  };
  const tick = (ms: number) => { state.wall += ms; state.mono += ms; };
  return { dataDir, state, lines, sessions, write, record, deps, clearOwner, make, signed, tick };
}

describe("a signed request", () => {
  it("opens one browser sign-in for the stored owner, for two minutes at most", () => {
    const { make, signed, sessions, state } = world();
    const answer = make().signed(signed({ purpose: "browser", ownerId: "acct_1234", ttlSeconds: 600, label: "My dashboard" }))!;
    expect(answer).toMatchObject({ status: 200, body: { purpose: "browser", expiresAt: state.wall + 120_000 } });
    expect(answer.body).not.toHaveProperty("code");
    const credential = answer.body.credential as string;
    expect(sessions.previewBrowserSignIn(credential)).toMatchObject({ owner: "ada@example.test" });
    expect(sessions.exchange({ code: credential, label: "", source: "x" }).ok).toBe(false);
    const redeemed = sessions.exchange({ code: credential, label: "", source: "x", browser: true, cookie: true });
    expect(redeemed).toMatchObject({ ok: true });
    expect(sessions.list()).toMatchObject([{ scopes: ["admin", "client"], owner: "ada@example.test" }]);
    expect(sessions.exchange({ code: credential, label: "", source: "x", browser: true, cookie: true }).ok).toBe(false);
  });

  it("is not answered at all without a key", () => {
    const { make, signed } = world({ install: false });
    const handoff = make();
    expect(handoff.signed(signed())).toBeNull();
    expect(handoff.status()).toEqual({ key: false });
  });

  it("refuses a wrong key, another route's signature, an old or replayed request, and a replay after a restart", () => {
    const { make, signed, tick } = world();
    const handoff = make();
    expect(handoff.signed(signed(undefined, { key: newKey() }))).toMatchObject({ status: 401, body: { error: "invalid_signature" } });
    expect(handoff.signed(signed(undefined, { path: "/api/cloud/plan" }))).toMatchObject({ status: 401, body: { error: "invalid_signature" } });
    tick(400_000);
    expect(handoff.signed(signed(undefined, { at: 1_790_000_050_000 }))).toMatchObject({ status: 401, body: { error: "stale_request" } });
    const once = signed();
    expect(handoff.signed(once)!.status).toBe(200);
    expect(handoff.signed(once)).toMatchObject({ status: 401, body: { error: "replayed_request" } });
    tick(1_000);
    expect(make().signed(once)).toMatchObject({ status: 401, body: { error: "stale_request" } });
  });

  it("refuses another owner, a request that brings an email, a missing purpose, a team claim and a bad body", () => {
    const { make, signed } = world(), handoff = make();
    const cases: Array<[unknown, number, string]> = [
      [{ purpose: "browser", ownerId: "acct_9999" }, 403, "wrong_owner"], [{ purpose: "browser" }, 403, "wrong_owner"],
      [{ purpose: "browser", ownerId: "acct_1234", owner: "eve@example.test" }, 400, "invalid_owner"],
      [{ ownerId: "acct_1234" }, 400, "invalid_purpose"], [{ purpose: "app", ownerId: "acct_1234" }, 400, "invalid_purpose"],
      [{ purpose: "browser", ownerId: "acct_1234", member: { email: "eve@example.test", role: "owner" } }, 400, "not_a_team"],
      [{ purpose: "browser", ownerId: "acct_1234", label: "a\nb" }, 400, "invalid_label"], [{ purpose: "browser", ownerId: "acct_1234", ttlSeconds: 0 }, 400, "invalid_ttl"],
      ["[]", 400, "invalid_body"], ["{", 400, "invalid_body"],
    ];
    for (const [body, status, error] of cases) expect(handoff.signed(signed(body)), error).toEqual({ status, body: { error } });
  });

  it("takes only https and the registered address", () => {
    const { make, signed, sessions } = world(), handoff = make();
    for (const origin of ["http://studio.example.test", "https://other.example.test", "https://studio.example.test:8443", null]) {
      expect(handoff.signed(signed(undefined, { origin }))).toMatchObject({ status: 403, body: { error: "wrong_address" } });
    }
    expect(sessions.openPairings()).toEqual([]);
  });

  it("limits failed requests by source, apart from ordinary sign-ins, and never refuses a valid signature for it", () => {
    const { make, signed, sessions, tick } = world(), handoff = make();
    const bad = () => handoff.signed(signed(undefined, { key: newKey() }))!.status;
    expect(Array.from({ length: 12 }, bad)).toEqual([...Array.from({ length: 10 }, () => 401), 429, 429]);
    expect(sessions.failureSources()).toEqual([]);
    expect(handoff.signed(signed())!.status).toBe(200);
    expect(handoff.signed(signed(undefined, { key: newKey(), source: "203.0.113.8" }))!.status).toBe(401);
    tick(61_000);
    expect(bad()).toBe(401);
  });

  it("forgets the oldest source when too many fail", () => {
    const { make, signed } = world(), handoff = make();
    const bad = (source: string) => handoff.signed(signed(undefined, { key: newKey(), source }))!.status;
    for (let n = 0; n < 11; n += 1) bad("first");
    expect(bad("first")).toBe(429);
    for (let n = 0; n < 1_000; n += 1) bad(`source-${n}`);
    expect(bad("first")).toBe(401);
  });
});

describe("the key file", () => {
  it("counts as no key when it is not whole, not owner-only, a link, or names a plain http or loopback address", () => {
    const { make, write, record, dataDir, lines, signed } = world({ install: false }), handoff = make(), path = join(dataDir, OWNER_HANDOFF_KEY_FILE);
    const refused = () => { expect(handoff.status()).toEqual({ key: false }); expect(handoff.signed(signed())).toBeNull(); };
    for (const over of [{ key: "short" }, { version: 2 }, { address: "http://studio.example.test" }, { address: "https://localhost" }, { address: `${ADDRESS}/x` }, { owner: { id: "acct_1234" } }, { extra: 1 }]) {
      write(record(over)); refused();
    }
    writeFileSync(path, JSON.stringify(record()) + " ".repeat(5_000), { mode: 0o600 }); refused();
    if (process.platform !== "win32") {
      write(record(), 0o644); refused();
      rmSync(path); writeFileSync(join(dataDir, "elsewhere"), JSON.stringify(record()), { mode: 0o600 }); symlinkSync(join(dataDir, "elsewhere"), path); refused();
      rmSync(path);
    }
    write(record());
    expect(handoff.status()).toMatchObject({ key: true, ready: true });
    expect(lines.join("\n")).not.toContain(record().key);
  });

  it("closes the open sign-ins of a key that was replaced or deleted", () => {
    const { make, write, record, signed, sessions, state, dataDir, tick } = world(), handoff = make();
    handoff.signed(signed());
    expect(sessions.openPairings()).toHaveLength(1);
    state.key = newKey(); write(record()); handoff.status(); tick(1_000);
    expect(sessions.openPairings()).toEqual([]);
    expect(handoff.signed(signed())!.status).toBe(200);
    rmSync(join(dataDir, OWNER_HANDOFF_KEY_FILE)); handoff.status();
    expect(sessions.openPairings()).toEqual([]);
  });
});

describe("bots outside a box", () => {
  it("stop the hand-off until the owner accepts the risk", () => {
    const { make, signed } = world({ boxed: "no" }), handoff = make();
    expect(handoff.signed(signed())).toMatchObject({ status: 403, body: { error: "bots_outside_box" } });
    expect(handoff.turnOn({ acceptBotsOutsideBox: false })).toMatchObject({ ready: false, blocked: "bots_outside_box" });
    expect(handoff.turnOn({ acceptBotsOutsideBox: true, forKey: "another" })).toBeNull();
    const shown = handoff.status();
    expect(shown).toMatchObject({ ready: false });
    expect(handoff.turnOn({ acceptBotsOutsideBox: true, forKey: shown.key ? shown.keyId : "" })).toMatchObject({ ready: true, everyBotBoxed: false });
    expect(handoff.signed(signed())!.status).toBe(200);
  });

  it("leave the key marked: with every bot in a box again it needs a new key, also after a restart", () => {
    const { make, signed, state, write, record, tick } = world({ boxed: "no" });
    make().turnOn({ acceptBotsOutsideBox: true });
    state.boxed = "yes";
    const handoff = make();
    expect(handoff.signed(signed())).toMatchObject({ status: 403, body: { error: "new_key_needed" } });
    expect(handoff.turnOn({ acceptBotsOutsideBox: true })).toMatchObject({ ready: false, blocked: "new_key_needed" });
    state.key = newKey(); write(record()); tick(1_000);
    expect(handoff.signed(signed())!.status).toBe(200);
  });

  it("mark a key that is there at the start, and one that arrives later, with no request to notice it", () => {
    vi.useFakeTimers();
    undo.push(() => vi.useRealTimers());
    const { make, state, write, record } = world({ boxed: "no" }), handoff = make();
    state.boxed = "yes";
    expect(handoff.status()).toMatchObject({ blocked: "new_key_needed" });
    state.boxed = "no"; state.key = newKey(); write(record());
    vi.advanceTimersByTime(30_000);
    state.boxed = "yes";
    expect(handoff.status()).toMatchObject({ blocked: "new_key_needed" });
  });

  it("mark each key, so an older one that comes back does not work either", () => {
    const { make, signed, state, write, record, tick } = world({ boxed: "no" }), handoff = make(), first = state.key;
    state.key = newKey(); write(record()); handoff.status();
    state.boxed = "yes"; state.key = first; write(record()); tick(1_000);
    expect(handoff.signed(signed())).toMatchObject({ status: 403, body: { error: "new_key_needed" } });
  });

  it.skipIf(process.platform === "win32")("mark a key in a file that Seira refuses to use", () => {
    const { make, signed, state, write, record, dataDir, tick } = world({ boxed: "no", install: false });
    const blocked = () => { state.boxed = "yes"; tick(1_000); expect(make().signed(signed())).toMatchObject({ status: 403, body: { error: "new_key_needed" } }); state.boxed = "no"; };
    write(record(), 0o644); make(); write(record()); blocked();
    state.key = newKey(); write(record({ address: "http://studio.example.test" })); make(); state.boxed = "yes"; write(record()); blocked();
    // No key can be told from this one, so the next that can be read counts as it. The one after that is new.
    state.key = newKey(); writeFileSync(join(dataDir, OWNER_HANDOFF_KEY_FILE), `key: ${state.key}`); make(); state.boxed = "yes"; write(record()); blocked();
    state.key = newKey(); write(record({ key: `${state.key}=` })); make(); state.boxed = "yes"; write(record()); blocked();
    state.boxed = "yes"; state.key = newKey(); write(record()); tick(1_000);
    expect(make().signed(signed())!.status).toBe(200);
  });

  it("mark the key in the desktop app too, which never answers", () => {
    vi.useFakeTimers();
    undo.push(() => vi.useRealTimers());
    const { deps, make, state, signed } = world({ boxed: "no" });
    expect(startOwnerHandoff("managed", deps())).toBeNull();
    state.boxed = "yes";
    expect(make().status()).toMatchObject({ ready: true });
    state.boxed = "no";
    expect(startOwnerHandoff("desktop", deps())).toBeNull();
    state.boxed = "yes";
    expect(make().signed(signed())).toMatchObject({ status: 403, body: { error: "new_key_needed" } });
    const served = startOwnerHandoff("self-hosted", deps())!;
    undo.push(served.stop);
    expect(served.status()).toMatchObject({ key: true });
  });

  it("cannot be accepted before the box is checked", () => {
    const { make, state, dataDir } = world({ boxed: "unproven" }), handoff = make();
    expect(handoff.turnOn({ acceptBotsOutsideBox: true })).toMatchObject({ blocked: "box_not_checked" });
    expect(readFileSync(join(dataDir, OWNER_HANDOFF_FILE), "utf8")).not.toContain("accepted");
    state.boxed = "no";
    expect(handoff.status()).toMatchObject({ blocked: "bots_outside_box" });
  });

  it("need the owner's word again for a new key", () => {
    const { make, state, write, record } = world({ boxed: "no" }), handoff = make();
    handoff.turnOn({ acceptBotsOutsideBox: true });
    state.key = newKey(); write(record());
    expect(handoff.status()).toMatchObject({ ready: false, blocked: "bots_outside_box" });
  });

  it("waits for the box's own check, and marks nothing meanwhile", () => {
    const { make, signed, state, dataDir } = world({ boxed: "unproven" }), handoff = make();
    expect(handoff.signed(signed())).toMatchObject({ status: 403, body: { error: "box_not_checked" } });
    expect(JSON.parse(readFileSync(join(dataDir, OWNER_HANDOFF_FILE), "utf8"))).not.toHaveProperty("exposed");
    state.boxed = "yes";
    expect(handoff.signed(signed())!.status).toBe(200);
  });

  it("reads the box as working only when its whole check passed", () => {
    const box = (enabled: boolean, checks: { passed: number; total: number; failed: string[] } | null) => everyBotBoxed({ enabled: () => enabled, report: () => ({ checks }) });
    expect(box(false, null)).toBe("no");
    expect(box(true, null)).toBe("unproven");
    expect(box(true, { passed: 23, total: 23, failed: [] })).toBe("yes");
    expect(box(true, { passed: 22, total: 23, failed: ["home"] })).toBe("no");
    expect(box(true, { passed: 0, total: 0, failed: [] })).toBe("no");
  });
});

it("stays off once an admin turned it off, closes the open sign-ins, and outlives a new key", () => {
  const { make, signed, sessions, state, write, record, dataDir, tick } = world(), handoff = make();
  handoff.signed(signed());
  expect(handoff.turnOff()).toMatchObject({ ready: false, blocked: "off" });
  expect(sessions.openPairings()).toEqual([]);
  state.key = newKey(); write(record()); tick(1_000);
  expect(make().signed(signed())).toMatchObject({ status: 403, body: { error: "off" } });
  expect(handoff.turnOn({ acceptBotsOutsideBox: false })).toMatchObject({ ready: true });
  const file = join(dataDir, OWNER_HANDOFF_FILE);
  expect(readFileSync(file, "utf8")).not.toContain(state.key);
  if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
});

it("a sign-in that was opened does not work once its key is gone, replaced or turned off", () => {
  for (const end of ["gone", "replaced", "off"] as const) {
    const { make, signed, sessions, state, write, record, dataDir } = world(), handoff = make(), other = make();
    const code = handoff.signed(signed())!.body.credential as string;
    if (end === "gone") rmSync(join(dataDir, OWNER_HANDOFF_KEY_FILE));
    else if (end === "replaced") { state.key = newKey(); write(record()); }
    else other.turnOff();
    expect(() => sessions.exchange({ code, label: "", source: "x", browser: true, cookie: true }), end).toThrow(/has ended/);
    expect(sessions.list()).toEqual([]);
  }
});

describe("a key for another owner", () => {
  const bob = { id: "acct_5678", email: "bob@example.test" };
  const ask = { purpose: "browser", ownerId: bob.id };

  it("opens nothing and ends nothing until the key file says that the server changed hands", () => {
    const { make, signed, state, write, record, clearOwner, tick } = world(), handoff = make();
    state.key = newKey(); write(record({ owner: bob })); tick(1_000);
    expect(handoff.signed(signed(ask))).toMatchObject({ status: 403, body: { error: "owner_changed" } });
    write(record({ owner: bob, replacesOwner: "acct_9999" }));
    expect(handoff.status()).toMatchObject({ blocked: "owner_changed" });
    expect(clearOwner).not.toHaveBeenCalled();
    write(record({ owner: bob, replacesOwner: "acct_1234" }));
    expect(handoff.signed(signed(ask))!.status).toBe(200);
    expect(clearOwner).toHaveBeenCalledTimes(1);
    make().status(); handoff.status();
    expect(clearOwner).toHaveBeenCalledTimes(1);
  });

  it("drops the previous owner's choices, and needs a new key", () => {
    const { make, state, write, record, clearOwner } = world(), handoff = make();
    handoff.turnOff();
    write(record({ owner: bob, replacesOwner: "acct_1234" }));
    expect(handoff.status()).toMatchObject({ blocked: "new_key_needed" });
    expect(clearOwner).not.toHaveBeenCalled();
    state.key = newKey(); write(record({ owner: bob, replacesOwner: "acct_1234" }));
    expect(handoff.status()).toMatchObject({ ready: true, owner: bob.email });
  });

  it("stays closed while the previous owner's sign-ins are there, and tries again", () => {
    const { make, state, write, record, clearOwner, dataDir, lines } = world(), handoff = make();
    state.key = newKey(); write(record({ owner: bob, replacesOwner: "acct_1234" }));
    clearOwner.mockReturnValueOnce("failed").mockReturnValueOnce("fixed-list");
    expect(handoff.status()).toMatchObject({ blocked: "clearing_previous_owner" });
    expect(handoff.status()).toMatchObject({ blocked: "sign_in_list_fixed" });
    rmSync(join(dataDir, OWNER_HANDOFF_FILE)); mkdirSync(join(dataDir, OWNER_HANDOFF_FILE));
    expect(handoff.status()).toMatchObject({ blocked: "clearing_previous_owner" });
    rmdirSync(join(dataDir, OWNER_HANDOFF_FILE));
    expect(handoff.status()).toMatchObject({ ready: true });
    expect(lines.filter((line) => line.includes("sign_in_list_fixed"))).toHaveLength(1);
  });

  it("waits until the server is ready, also when it never saw the first owner's key", () => {
    const { deps, write, record, clearOwner } = world({ install: false });
    write(record({ owner: bob, replacesOwner: "acct_1234" }));
    const handoff = createOwnerHandoff(deps());
    undo.push(handoff.stop);
    expect(handoff.status()).toMatchObject({ blocked: "clearing_previous_owner" });
    expect(clearOwner).not.toHaveBeenCalled();
    handoff.start();
    expect(clearOwner).toHaveBeenCalledTimes(1);
    expect(handoff.status()).toMatchObject({ ready: true });
  });

  it("is told from the same owner after the key was deleted, and an email change is no new owner", () => {
    const { make, state, write, record, dataDir, clearOwner } = world(), handoff = make();
    rmSync(join(dataDir, OWNER_HANDOFF_KEY_FILE)); handoff.status();
    state.key = newKey(); write(record({ owner: { id: "acct_1234", email: "ada@new.example.test" } }));
    expect(handoff.status()).toMatchObject({ ready: true, owner: "ada@new.example.test" });
    rmSync(join(dataDir, OWNER_HANDOFF_KEY_FILE)); handoff.status();
    state.key = newKey(); write(record({ owner: bob }));
    expect(handoff.status()).toMatchObject({ blocked: "owner_changed" });
    expect(clearOwner).not.toHaveBeenCalled();
  });
});

it("closes the open sign-ins also when the choice cannot be saved", () => {
  const { make, signed, sessions, dataDir } = world(), handoff = make();
  handoff.signed(signed());
  rmSync(join(dataDir, OWNER_HANDOFF_FILE)); mkdirSync(join(dataDir, OWNER_HANDOFF_FILE));
  expect(() => handoff.turnOff()).toThrow();
  expect(sessions.openPairings()).toEqual([]);
});

it("a choice file that cannot be understood counts as off, with the key marked", () => {
  const { make, dataDir, state, write, record } = world();
  writeFileSync(join(dataDir, OWNER_HANDOFF_FILE), "{", { mode: 0o600 });
  const handoff = make();
  expect(handoff.status()).toMatchObject({ ready: false, blocked: "off" });
  expect(handoff.turnOn({ acceptBotsOutsideBox: false })).toMatchObject({ ready: false, blocked: "new_key_needed" });
  state.key = newKey(); write(record());
  expect(handoff.status()).toMatchObject({ ready: true });
});
