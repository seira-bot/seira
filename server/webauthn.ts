// WebAuthn level 2 verification with node:crypto only. Registrations use attestation "none", so no certificate is checked.
import { createHash, createPublicKey, timingSafeEqual, verify, type KeyObject } from "node:crypto";
import { parse } from "tldts";

export const ALG_ES256 = -7;
export const ALG_EDDSA = -8;
export const ALG_RS256 = -257;
export const SUPPORTED_ALGORITHMS: readonly number[] = [ALG_ES256, ALG_EDDSA, ALG_RS256];

/** WebAuthn authenticator data flags. */
const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_BE = 0x08;
const FLAG_BS = 0x10;
const FLAG_AT = 0x40;

const MAX_CREDENTIAL_ID_BYTES = 1023;
const MAX_FIELD_CHARS = 16_384;
const TRANSPORTS = new Set(["usb", "nfc", "ble", "hybrid", "internal", "smart-card"]);

const BASE64URL = /^[A-Za-z0-9_-]*$/;

export function decodeB64url(value: unknown): Buffer | null {
  if (typeof value !== "string" || value.length > MAX_FIELD_CHARS || !BASE64URL.test(value) || value.length % 4 === 1) return null;
  return Buffer.from(value, "base64url");
}

export const encodeB64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

const sha256 = (data: Uint8Array | string): Buffer => createHash("sha256").update(data).digest();

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface AuthenticatorData {
  rpIdHash: Buffer;
  flags: number;
  signCount: number;
  userPresent: boolean;
  userVerified: boolean;
  backupEligible: boolean;
  backedUp: boolean;
  attested?: { aaguid: Buffer; credentialId: Buffer };
}

export function parseAuthenticatorData(buffer: Uint8Array): AuthenticatorData | null {
  if (buffer.length < 37) return null;
  const bytes = Buffer.from(buffer);
  const flags = bytes[32]!;
  const parsed: AuthenticatorData = {
    rpIdHash: bytes.subarray(0, 32),
    flags,
    signCount: bytes.readUInt32BE(33),
    userPresent: (flags & FLAG_UP) !== 0,
    userVerified: (flags & FLAG_UV) !== 0,
    backupEligible: (flags & FLAG_BE) !== 0,
    backedUp: (flags & FLAG_BS) !== 0,
  };
  if ((flags & FLAG_AT) === 0) return parsed;
  if (bytes.length < 55) return null;
  const length = bytes.readUInt16BE(53);
  if (length > MAX_CREDENTIAL_ID_BYTES || bytes.length < 55 + length) return null;
  parsed.attested = { aaguid: bytes.subarray(37, 53), credentialId: bytes.subarray(55, 55 + length) };
  return parsed;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** The checks that registration and sign-in share: the client data, then the authenticator data. */
function checkCeremony(
  response: Record<string, unknown>,
  expected: { type: "webauthn.create" | "webauthn.get"; challenge: string; origin: string; rpId: string },
): { ok: true; clientData: Buffer; auth: AuthenticatorData; authBytes: Buffer } | { ok: false; reason: string } {
  const clientData = decodeB64url(response.clientDataJSON);
  const authBytes = decodeB64url(response.authenticatorData);
  if (!clientData || !authBytes) return { ok: false, reason: "malformed" };
  let data: Record<string, unknown> | null;
  try {
    data = record(JSON.parse(clientData.toString("utf8")));
  } catch {
    return { ok: false, reason: "client data" };
  }
  if (!data) return { ok: false, reason: "client data" };
  if (data.type !== expected.type) return { ok: false, reason: "type" };
  const challenge = typeof data.challenge === "string" ? Buffer.from(data.challenge) : null;
  if (!challenge || !sameBytes(challenge, Buffer.from(expected.challenge))) return { ok: false, reason: "challenge" };
  if (typeof data.origin !== "string" || !sameBytes(Buffer.from(data.origin), Buffer.from(expected.origin))) return { ok: false, reason: "origin" };
  if (data.crossOrigin === true) return { ok: false, reason: "cross origin" };
  const auth = parseAuthenticatorData(authBytes);
  if (!auth) return { ok: false, reason: "authenticator data" };
  if (!sameBytes(auth.rpIdHash, sha256(expected.rpId))) return { ok: false, reason: "rp id hash" };
  if (!auth.userPresent) return { ok: false, reason: "user presence" };
  if (!auth.userVerified) return { ok: false, reason: "user verification" };
  // A credential that is backed up must be one that can be backed up.
  if (auth.backedUp && !auth.backupEligible) return { ok: false, reason: "backup flags" };
  return { ok: true, clientData, auth, authBytes };
}

function publicKeyMatches(key: KeyObject, alg: number): boolean {
  if (alg === ALG_ES256) return key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1";
  if (alg === ALG_EDDSA) return key.asymmetricKeyType === "ed25519";
  if (alg === ALG_RS256) {
    const details = key.asymmetricKeyDetails;
    const bits = details?.modulusLength ?? 0;
    return key.asymmetricKeyType === "rsa" && bits >= 2048 && bits <= 4096 && details?.publicExponent === 65537n;
  }
  return false;
}

function loadPublicKey(spki: Buffer, alg: number): KeyObject | null {
  try {
    const key = createPublicKey({ key: spki, format: "der", type: "spki" });
    return publicKeyMatches(key, alg) ? key : null;
  } catch {
    return null;
  }
}

export interface VerifiedRegistration {
  credentialId: string;
  publicKey: string;
  alg: number;
  signCount: number;
  backupEligible: boolean;
  backedUp: boolean;
  transports: string[];
}

export function verifyRegistration(input: { credential: unknown; expectedChallenge: string; origin: string; rpId: string }): { ok: true; value: VerifiedRegistration } | { ok: false; reason: string } {
  const credential = record(input.credential);
  const response = record(credential?.response);
  if (!credential || !response) return { ok: false, reason: "malformed" };
  if (credential.type !== "public-key") return { ok: false, reason: "credential type" };
  const checked = checkCeremony(response, { type: "webauthn.create", challenge: input.expectedChallenge, origin: input.origin, rpId: input.rpId });
  if (!checked.ok) return checked;
  const { auth } = checked;
  if (!auth.attested) return { ok: false, reason: "no credential data" };
  const rawId = decodeB64url(credential.rawId);
  if (!rawId || rawId.length === 0 || rawId.length > MAX_CREDENTIAL_ID_BYTES) return { ok: false, reason: "credential id" };
  if (credential.id !== encodeB64url(rawId) || !sameBytes(auth.attested.credentialId, rawId)) return { ok: false, reason: "credential id" };
  const alg = response.publicKeyAlgorithm;
  if (typeof alg !== "number" || !SUPPORTED_ALGORITHMS.includes(alg)) return { ok: false, reason: "algorithm" };
  const spki = decodeB64url(response.publicKey);
  const key = spki ? loadPublicKey(spki, alg) : null;
  if (!spki || !key) return { ok: false, reason: "public key" };
  const transports = Array.isArray(response.transports)
    ? response.transports.filter((entry): entry is string => typeof entry === "string" && TRANSPORTS.has(entry)).slice(0, 8)
    : [];
  return {
    ok: true,
    value: {
      credentialId: encodeB64url(rawId),
      publicKey: encodeB64url(key.export({ type: "spki", format: "der" })),
      alg,
      signCount: auth.signCount,
      backupEligible: auth.backupEligible,
      backedUp: auth.backedUp,
      transports,
    },
  };
}

export interface StoredCredential {
  publicKey: string;
  alg: number;
  signCount: number;
  backupEligible: boolean;
}

export type AssertionResult = { ok: true; signCount: number; backedUp: boolean } | { ok: false; reason: string };

export function verifyAssertion(input: { credential: unknown; expectedChallenge: string; origin: string; rpId: string; stored: StoredCredential; expectedUserHandle: string }): AssertionResult {
  const credential = record(input.credential);
  const response = record(credential?.response);
  if (!credential || !response) return { ok: false, reason: "malformed" };
  if (credential.type !== "public-key") return { ok: false, reason: "credential type" };
  const rawId = decodeB64url(credential.rawId);
  if (!rawId || credential.id !== encodeB64url(rawId)) return { ok: false, reason: "credential id" };
  const checked = checkCeremony(response, { type: "webauthn.get", challenge: input.expectedChallenge, origin: input.origin, rpId: input.rpId });
  if (!checked.ok) return checked;
  const { auth, clientData, authBytes } = checked;
  const handle = decodeB64url(response.userHandle);
  const expectedHandle = decodeB64url(input.expectedUserHandle);
  if (!handle || !expectedHandle || !sameBytes(handle, expectedHandle)) return { ok: false, reason: "user handle" };
  if (auth.backupEligible !== input.stored.backupEligible) return { ok: false, reason: "backup eligibility changed" };
  const spki = decodeB64url(input.stored.publicKey);
  const key = spki ? loadPublicKey(spki, input.stored.alg) : null;
  const signature = decodeB64url(response.signature);
  if (!key || !signature) return { ok: false, reason: "malformed" };
  const signed = Buffer.concat([authBytes, sha256(clientData)]);
  let valid = false;
  try {
    if (input.stored.alg === ALG_ES256) valid = verify("sha256", signed, { key, dsaEncoding: "der" }, signature);
    else if (input.stored.alg === ALG_RS256) valid = verify("sha256", signed, key, signature);
    else valid = verify(null, signed, key, signature);
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, reason: "signature" };
  // A counter that stands still or goes back means another copy of this credential signed.
  if ((input.stored.signCount !== 0 || auth.signCount !== 0) && auth.signCount <= input.stored.signCount) return { ok: false, reason: "counter" };
  return { ok: true, signCount: auth.signCount, backedUp: auth.backedUp };
}

/** The relying party for a request: only an origin that the server itself trusts, over https, on a name that is not an
 * address, a local name or a public suffix. Never derived from the Host header, which a client writes. */
export function trustedRp(origin: string | undefined | null, trusted: readonly string[]): { origin: string; rpId: string } | null {
  if (typeof origin !== "string" || !trusted.includes(origin)) return null;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.origin !== origin) return null;
  const hostname = url.hostname.toLowerCase();
  if (hostname.startsWith("[") || hostname === "localhost" || hostname.endsWith(".localhost")) return null;
  const parsed = parse(hostname);
  if (parsed.isIp || !parsed.hostname || parsed.publicSuffix === null || parsed.hostname === parsed.publicSuffix) return null;
  return { origin, rpId: hostname };
}
