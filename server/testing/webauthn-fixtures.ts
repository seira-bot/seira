// Builds WebAuthn registrations and assertions by hand, with real keys, for the tests of the passkey server.
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";

export type Kind = "es256" | "eddsa" | "rs256";
export const ALG: Record<Kind, number> = { es256: -7, eddsa: -8, rs256: -257 };

export const FLAG = { UP: 0x01, UV: 0x04, BE: 0x08, BS: 0x10, AT: 0x40 } as const;

export interface Authenticator {
  kind: Kind;
  alg: number;
  privateKey: KeyObject;
  /** SPKI, base64url. */
  publicKey: string;
  credentialId: Buffer;
}

export function makeAuthenticator(kind: Kind = "es256"): Authenticator {
  const pair = kind === "es256" ? generateKeyPairSync("ec", { namedCurve: "P-256" })
    : kind === "eddsa" ? generateKeyPairSync("ed25519")
      : generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    kind, alg: ALG[kind], privateKey: pair.privateKey,
    publicKey: pair.publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
    credentialId: randomBytes(32),
  };
}

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest();
export const b64 = (value: Buffer | string) => Buffer.from(value).toString("base64url");

export function authData(input: { rpId: string; flags: number; signCount?: number; credentialId?: Buffer }): Buffer {
  const head = Buffer.alloc(37);
  sha256(input.rpId).copy(head, 0);
  head[32] = input.flags;
  head.writeUInt32BE(input.signCount ?? 0, 33);
  if (!input.credentialId) return head;
  const length = Buffer.alloc(2);
  length.writeUInt16BE(input.credentialId.length);
  return Buffer.concat([head, Buffer.alloc(16), length, input.credentialId, Buffer.from([0xa5, 0x01, 0x02])]);
}

export function clientData(input: { type: string; challenge: string; origin: string; crossOrigin?: boolean }): Buffer {
  return Buffer.from(JSON.stringify({ type: input.type, challenge: input.challenge, origin: input.origin, ...(input.crossOrigin === undefined ? {} : { crossOrigin: input.crossOrigin }) }));
}

export function signWith(auth: Authenticator, data: Buffer): Buffer {
  return auth.kind === "eddsa" ? sign(null, data, auth.privateKey) : sign("sha256", data, auth.privateKey);
}

export interface Ceremony {
  rpId: string;
  origin: string;
  challenge: string;
  flags?: number;
  signCount?: number;
  type?: string;
  crossOrigin?: boolean;
  rpIdForHash?: string;
}

const UP_UV = FLAG.UP | FLAG.UV;

export function registration(auth: Authenticator, ceremony: Ceremony, tamper: { id?: string; rawId?: Buffer; alg?: number; publicKey?: string; attested?: boolean } = {}) {
  const attested = tamper.attested !== false;
  const data = authData({ rpId: ceremony.rpIdForHash ?? ceremony.rpId, flags: (ceremony.flags ?? UP_UV) | (attested ? FLAG.AT : 0), signCount: ceremony.signCount, ...(attested ? { credentialId: auth.credentialId } : {}) });
  const rawId = tamper.rawId ?? auth.credentialId;
  return {
    id: tamper.id ?? b64(rawId), rawId: b64(rawId), type: "public-key",
    response: {
      clientDataJSON: b64(clientData({ type: ceremony.type ?? "webauthn.create", challenge: ceremony.challenge, origin: ceremony.origin, crossOrigin: ceremony.crossOrigin })),
      authenticatorData: b64(data), publicKey: tamper.publicKey ?? auth.publicKey, publicKeyAlgorithm: tamper.alg ?? auth.alg, transports: ["internal"],
    },
  };
}

export function assertion(auth: Authenticator, ceremony: Ceremony, userHandle: string, tamper: { signature?: Buffer; id?: string } = {}) {
  const data = authData({ rpId: ceremony.rpIdForHash ?? ceremony.rpId, flags: ceremony.flags ?? UP_UV, signCount: ceremony.signCount });
  const client = clientData({ type: ceremony.type ?? "webauthn.get", challenge: ceremony.challenge, origin: ceremony.origin, crossOrigin: ceremony.crossOrigin });
  const signature = tamper.signature ?? signWith(auth, Buffer.concat([data, sha256(client)]));
  return {
    id: tamper.id ?? b64(auth.credentialId), rawId: b64(auth.credentialId), type: "public-key",
    response: { clientDataJSON: b64(client), authenticatorData: b64(data), signature: b64(signature), userHandle },
  };
}
