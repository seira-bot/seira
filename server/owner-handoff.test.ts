import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { cloudRequestSignature } from "./cloud-home.ts";
import { createOwnerHandoff, everyBotBoxed, OWNER_HANDOFF_FILE, OWNER_HANDOFF_KEY_FILE, type EveryBotBoxed } from "./owner-handoff.ts";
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
  const make = () => {
    const handoff = createOwnerHandoff({ dataDir, sessions, boxed: () => state.boxed, log: (line) => lines.push(line), now, monoNow, startedAt: state.wall, startedMono: state.mono });
    undo.push(handoff.stop);
    return handoff;
  };
  undo.push(() => removeTempDir(dataDir), () => removeTempDir(sessionsDir), () => sessions.close());
  const signed = (body: unknown = { purpose: "browser", ownerId: "acct_1234" }, over: { key?: string; at?: number; nonce?: string; origin?: string | null; source?: string; path?: string } = {}) => {
    const bytes = Buffer.from(typeof body === "string" ? body : JSON.stringify(body)), timestamp = String(Math.floor((over.at ?? state.wall) / 1000)), nonce = over.nonce ?? randomBytes(16).toString("base64url");
    return { timestamp, nonce, body: bytes, source: over.source ?? "203.0.113.7", origin: over.origin === undefined ? ADDRESS : over.origin,
      signature: `v1=${cloudRequestSignature(over.key ?? state.key, timestamp, nonce, "POST", over.path ?? "/api/cloud/pairing", bytes)}` };
  };
  const tick = (ms: number) => { state.wall += ms; state.mono += ms; };
  return { dataDir, state, lines, sessions, write, record, make, signed, tick };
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
});

describe("the key file", () => {
  it("counts as no key when it is not whole, not owner-only, a link, or names a plain http or loopback address", () => {
    const { make, write, record, dataDir, lines, signed } = world({ install: false }), handoff = make(), path = join(dataDir, OWNER_HANDOFF_KEY_FILE);
    const refused = () => { expect(handoff.status()).toEqual({ key: false }); expect(handoff.signed(signed())).toBeNull(); };
    for (const over of [{ key: "short" }, { version: 2 }, { address: "http://studio.example.test" }, { address: "https://localhost" }, { address: `${ADDRESS}/x` }, { owner: { id: "acct_1234" } }, { extra: 1 }]) {
      write(record(over)); refused();
    }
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
    expect(handoff.turnOn({ acceptBotsOutsideBox: true })).toMatchObject({ ready: true, everyBotBoxed: false });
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

  it("need the owner's word again for a new key", () => {
    const { make, state, write, record } = world({ boxed: "no" }), handoff = make();
    handoff.turnOn({ acceptBotsOutsideBox: true });
    state.key = newKey(); write(record());
    expect(handoff.status()).toMatchObject({ ready: false, blocked: "bots_outside_box" });
  });

  it("waits for the box's own check, and marks nothing meanwhile", () => {
    const { make, signed, state, dataDir } = world({ boxed: "unproven" }), handoff = make();
    expect(handoff.signed(signed())).toMatchObject({ status: 403, body: { error: "box_not_checked" } });
    expect(existsSync(join(dataDir, OWNER_HANDOFF_FILE))).toBe(false);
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

it("a choice file that cannot be understood counts as off, with the key marked", () => {
  const { make, dataDir, state, write, record } = world();
  writeFileSync(join(dataDir, OWNER_HANDOFF_FILE), "{", { mode: 0o600 });
  const handoff = make();
  expect(handoff.status()).toMatchObject({ ready: false, blocked: "off" });
  expect(handoff.turnOn({ acceptBotsOutsideBox: false })).toMatchObject({ ready: false, blocked: "new_key_needed" });
  state.key = newKey(); write(record());
  expect(handoff.status()).toMatchObject({ ready: true });
});
