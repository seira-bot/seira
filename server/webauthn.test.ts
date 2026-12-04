import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";

import { assertion, b64, FLAG, makeAuthenticator, registration, type Authenticator, type Ceremony, type Kind } from "./testing/webauthn-fixtures.ts";
import { parseAuthenticatorData, trustedRp, verifyAssertion, verifyRegistration } from "./webauthn.ts";

const RP = "seira.example.com";
const ORIGIN = `https://${RP}`;
const CHALLENGE = b64("challenge-bytes-for-test-0123456789");
const HANDLE = b64("person-handle-0123456789abcdef0123");
const ceremony = (extra: Partial<Ceremony> = {}): Ceremony => ({ rpId: RP, origin: ORIGIN, challenge: CHALLENGE, ...extra });
const kinds: Kind[] = ["es256", "eddsa", "rs256"];
const auths = new Map<Kind, Authenticator>(kinds.map((kind) => [kind, makeAuthenticator(kind)]));
const es = auths.get("es256")!;

const register = (credential: unknown, extra: { rpId?: string; origin?: string; challenge?: string } = {}) =>
  verifyRegistration({ credential, expectedChallenge: extra.challenge ?? CHALLENGE, origin: extra.origin ?? ORIGIN, rpId: extra.rpId ?? RP });
const stored = (auth: Authenticator, over: { signCount?: number; backupEligible?: boolean } = {}) => ({ publicKey: auth.publicKey, alg: auth.alg, signCount: over.signCount ?? 0, backupEligible: over.backupEligible ?? false });
const assertWith = (auth: Authenticator, credential: unknown, over: { signCount?: number; backupEligible?: boolean; handle?: string } = {}) =>
  verifyAssertion({ credential, expectedChallenge: CHALLENGE, origin: ORIGIN, rpId: RP, stored: stored(auth, over), expectedUserHandle: over.handle ?? HANDLE });

describe("registration", () => {
  it.each(kinds)("accepts a valid %s registration", (kind) => {
    const auth = auths.get(kind)!;
    const result = register(registration(auth, ceremony({ signCount: 0 })));
    expect(result).toMatchObject({ ok: true, value: { credentialId: b64(auth.credentialId), alg: auth.alg, publicKey: auth.publicKey, signCount: 0, backupEligible: false, transports: ["internal"] } });
  });

  it("reads the backup flags", () => {
    const result = register(registration(es, ceremony({ flags: FLAG.UP | FLAG.UV | FLAG.BE | FLAG.BS })));
    expect(result).toMatchObject({ ok: true, value: { backupEligible: true, backedUp: true } });
  });

  it.each<[string, Partial<Ceremony>, string]>([
    ["a wrong client data type", { type: "webauthn.get" }, "type"],
    ["a wrong origin in the client data", { origin: "https://evil.example.com" }, "origin"],
    ["crossOrigin true", { crossOrigin: true }, "cross origin"],
    ["a wrong rp id hash", { rpIdForHash: "other.example.com" }, "rp id hash"],
    ["a missing user presence flag", { flags: FLAG.UV }, "user presence"],
    ["a missing user verification flag", { flags: FLAG.UP }, "user verification"],
    ["a backed up flag without backup eligibility", { flags: FLAG.UP | FLAG.UV | FLAG.BS }, "backup flags"],
  ])("refuses %s", (_name, extra, reason) => {
    expect(register(registration(es, ceremony(extra)))).toEqual({ ok: false, reason });
  });

  it("refuses a wrong challenge", () => {
    expect(register(registration(es, ceremony({ challenge: b64("another") })))).toEqual({ ok: false, reason: "challenge" });
  });

  it("refuses a registration without credential data", () => {
    expect(register(registration(es, ceremony(), { attested: false }))).toEqual({ ok: false, reason: "no credential data" });
  });

  it("refuses an id that is not the raw id, and a raw id that is not in the authenticator data", () => {
    expect(register(registration(es, ceremony(), { id: b64("x") }))).toEqual({ ok: false, reason: "credential id" });
    expect(register(registration(es, ceremony(), { rawId: Buffer.from("other"), id: b64("other") }))).toEqual({ ok: false, reason: "credential id" });
  });

  it("refuses an unsupported algorithm", () => {
    expect(register(registration(es, ceremony(), { alg: -35 }))).toEqual({ ok: false, reason: "algorithm" });
  });

  it("refuses a key that does not match the algorithm", () => {
    expect(register(registration(es, ceremony(), { alg: -8 }))).toEqual({ ok: false, reason: "public key" });
    expect(register(registration(auths.get("eddsa")!, ceremony(), { alg: -7 }))).toEqual({ ok: false, reason: "public key" });
    expect(register(registration(es, ceremony(), { publicKey: b64("not a key") }))).toEqual({ ok: false, reason: "public key" });
  });

  it("F1 accepts an RSA key of 2048 to 4096 bits and refuses 1024 bits, 4104 bits and another public exponent", () => {
    const rsa = (modulusLength: number, publicExponent?: number) => generateKeyPairSync("rsa", { modulusLength, ...(publicExponent ? { publicExponent } : {}) }).publicKey.export({ type: "spki", format: "der" }).toString("base64url");
    const asked = (publicKey: string) => register(registration(auths.get("rs256")!, ceremony(), { publicKey }));
    expect(asked(rsa(4096))).toMatchObject({ ok: true });
    expect(asked(rsa(1024))).toEqual({ ok: false, reason: "public key" });
    expect(asked(rsa(4104))).toEqual({ ok: false, reason: "public key" });
    expect(asked(rsa(2048, 3))).toEqual({ ok: false, reason: "public key" });
  }, 60_000);

  it("refuses a credential type other than public-key and an object that is not a credential", () => {
    expect(register({ ...registration(es, ceremony()), type: "password" })).toEqual({ ok: false, reason: "credential type" });
    expect(register("nope")).toEqual({ ok: false, reason: "malformed" });
  });
});

describe("authenticator data", () => {
  it("refuses short buffers", () => {
    expect(parseAuthenticatorData(Buffer.alloc(36))).toBeNull();
    const cut = Buffer.alloc(40);
    cut[32] = FLAG.AT;
    expect(parseAuthenticatorData(cut)).toBeNull();
  });
});

describe("assertion", () => {
  it.each(kinds)("accepts a valid %s assertion", (kind) => {
    const auth = auths.get(kind)!;
    expect(assertWith(auth, assertion(auth, ceremony({ signCount: 5 }), HANDLE), { signCount: 4 })).toEqual({ ok: true, signCount: 5, backedUp: false });
  });

  it.each<[string, Partial<Ceremony>, string]>([
    ["a wrong type", { type: "webauthn.create" }, "type"],
    ["a wrong origin", { origin: "https://evil.example.com" }, "origin"],
    ["crossOrigin true", { crossOrigin: true }, "cross origin"],
    ["a wrong rp id hash", { rpIdForHash: "other.example.com" }, "rp id hash"],
    ["a missing user presence flag", { flags: FLAG.UV }, "user presence"],
    ["a missing user verification flag", { flags: FLAG.UP }, "user verification"],
  ])("refuses %s", (_name, extra, reason) => {
    expect(assertWith(es, assertion(es, ceremony(extra), HANDLE))).toEqual({ ok: false, reason });
  });

  it("refuses a wrong challenge", () => {
    expect(assertWith(es, assertion(es, ceremony({ challenge: b64("other") }), HANDLE))).toEqual({ ok: false, reason: "challenge" });
  });

  it("refuses a wrong user handle", () => {
    expect(assertWith(es, assertion(es, ceremony(), b64("somebody else")))).toEqual({ ok: false, reason: "user handle" });
    expect(assertWith(es, assertion(es, ceremony(), ""))).toEqual({ ok: false, reason: "user handle" });
  });

  it("refuses a bad signature", () => {
    const other = makeAuthenticator("es256");
    expect(assertWith(es, assertion(other, ceremony(), HANDLE))).toEqual({ ok: false, reason: "signature" });
    expect(assertWith(es, assertion(es, ceremony(), HANDLE, { signature: Buffer.from("junk") }))).toEqual({ ok: false, reason: "signature" });
  });

  it("refuses an id that is not the raw id", () => {
    expect(assertWith(es, assertion(es, ceremony(), HANDLE, { id: b64("x") }))).toEqual({ ok: false, reason: "credential id" });
  });

  it("refuses a counter that does not increase when either counter is not zero", () => {
    expect(assertWith(es, assertion(es, ceremony({ signCount: 5 }), HANDLE), { signCount: 5 })).toEqual({ ok: false, reason: "counter" });
    expect(assertWith(es, assertion(es, ceremony({ signCount: 3 }), HANDLE), { signCount: 5 })).toEqual({ ok: false, reason: "counter" });
    expect(assertWith(es, assertion(es, ceremony({ signCount: 0 }), HANDLE), { signCount: 5 })).toEqual({ ok: false, reason: "counter" });
  });

  it("accepts a counter that stays at zero", () => {
    expect(assertWith(es, assertion(es, ceremony({ signCount: 0 }), HANDLE), { signCount: 0 })).toMatchObject({ ok: true, signCount: 0 });
  });

  it("refuses a change of backup eligibility, and reports the backed up flag", () => {
    const changed = assertion(es, ceremony({ flags: FLAG.UP | FLAG.UV | FLAG.BE }), HANDLE);
    expect(assertWith(es, changed, { backupEligible: false })).toEqual({ ok: false, reason: "backup eligibility changed" });
    const synced = assertion(es, ceremony({ flags: FLAG.UP | FLAG.UV | FLAG.BE | FLAG.BS, signCount: 1 }), HANDLE);
    expect(assertWith(es, synced, { backupEligible: true })).toEqual({ ok: true, signCount: 1, backedUp: true });
  });
});

describe("trustedRp", () => {
  const trusted = ["https://seira.example.com", "https://box.tail1234.ts.net", "https://localhost", "https://127.0.0.1", "https://[::1]", "https://com", "https://co.uk", "https://dev.localhost", "http://seira.example.com", "https://intranet"];

  it("returns the origin and its host as the rp id for a trusted https name", () => {
    expect(trustedRp("https://seira.example.com", trusted)).toEqual({ origin: "https://seira.example.com", rpId: "seira.example.com" });
    expect(trustedRp("https://box.tail1234.ts.net", trusted)).toEqual({ origin: "https://box.tail1234.ts.net", rpId: "box.tail1234.ts.net" });
  });

  it.each([
    ["an origin that is not trusted", "https://other.example.com"],
    ["a missing origin", undefined],
    ["localhost", "https://localhost"],
    ["a localhost subdomain", "https://dev.localhost"],
    ["an IPv4 address", "https://127.0.0.1"],
    ["an IPv6 address", "https://[::1]"],
    ["a public suffix", "https://com"],
    ["a multi-label public suffix", "https://co.uk"],
    ["a single-label name", "https://intranet"],
    ["plain http", "http://seira.example.com"],
  ])("refuses %s", (_name, origin) => {
    expect(trustedRp(origin, trusted)).toBeNull();
  });
});
