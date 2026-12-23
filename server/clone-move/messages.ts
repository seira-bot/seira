import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";

import { z } from "zod";

export const operationId = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
/** An installation as the other side pins it: its id and its Ed25519 public key (SPKI, base64url). */
export const installationIdentity = z.strictObject({ installation: z.string().regex(/^[\w-]{1,100}$/u), key: z.string().regex(/^[\w-]{40,200}$/u) });
export type InstallationIdentity = z.infer<typeof installationIdentity>;

/** `staged`: the target says that it holds itself for this operation and runs nothing, so it can also answer an undo.
 * `cancel`: the source says that it gave this operation up and never stops for it.
 * `frozen`: the source says that it stopped for this operation. `undo`: the source asks the target to stop for good.
 * `stopped`: the target proves that no work of this operation runs there or can ever start. */
export type CloneMessageKind = "staged" | "cancel" | "frozen" | "undo" | "stopped";
const SIGNER = { staged: "target", cancel: "source", frozen: "source", undo: "source", stopped: "target" } as const satisfies Record<CloneMessageKind, "source" | "target">;

export const cloneMessage = z.strictObject({
  kind: z.enum(["staged", "cancel", "frozen", "undo", "stopped"]),
  operation: operationId,
  /** The one freeze that the message is about; null for `staged` and `cancel`, which come before it. */
  freeze: operationId.nullable(),
  signature: z.string().regex(/^[\w-]{86}$/u),
});
export type CloneMessage = z.infer<typeof cloneMessage>;

/** What the source sends as its data. Only the target gets to see it: the token lets its holder send the file, and the
 * password opens it. */
export const copyOffer = z.strictObject({
  bytes: z.number().int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/u),
  password: z.string().regex(/^[\w-]{43}$/u),
  token: z.string().regex(/^[\w-]{43}$/u),
});
export type CopyOffer = z.infer<typeof copyOffer>;
const signedOffer = z.strictObject({ freeze: operationId, offer: copyOffer, signature: z.string().regex(/^[\w-]{86}$/u) });
export type SignedOffer = z.infer<typeof signedOffer>;

export interface CloneParties {
  operation: string;
  source: InstallationIdentity;
  target: InstallationIdentity;
}

export function newIdentityKey(): { key: string; secret: string } {
  const pair = generateKeyPairSync("ed25519");
  return {
    key: pair.publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
    secret: pair.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64url"),
  };
}

const publicKey = (key: string) => createPublicKey({ key: Buffer.from(key, "base64url"), type: "spki", format: "der" });
const privateKey = (secret: string) => createPrivateKey({ key: Buffer.from(secret, "base64url"), type: "pkcs8", format: "der" });

/** False for anything but an Ed25519 public key in its one canonical spelling. */
export function usableKey(key: string): boolean {
  try {
    const read = publicKey(key);
    return read.asymmetricKeyType === "ed25519" && read.export({ type: "spki", format: "der" }).toString("base64url") === key;
  } catch {
    return false;
  }
}

export function keyPairMatches(key: string, secret: string): boolean {
  try {
    return usableKey(key) && createPublicKey(privateKey(secret)).export({ type: "spki", format: "der" }).toString("base64url") === key;
  } catch {
    return false;
  }
}

function signedBytes(kind: CloneMessageKind, { operation, source, target }: CloneParties, freeze: string | null): Buffer {
  return Buffer.from(JSON.stringify(["seira clone move v1", kind, operation, source.installation, source.key, target.installation, target.key, freeze]));
}

export function signMessage(kind: CloneMessageKind, parties: CloneParties, freeze: string | null, secret: string): CloneMessage {
  return { kind, operation: parties.operation, freeze, signature: sign(null, signedBytes(kind, parties, freeze), privateKey(secret)).toString("base64url") };
}

/** The message, when its signer is this operation's source or target as the kind requires; null for any other. */
export function verifiedMessage(kind: CloneMessageKind, parties: CloneParties, value: unknown): CloneMessage | null {
  const message = cloneMessage.safeParse(value);
  if (!message.success || message.data.kind !== kind || message.data.operation !== parties.operation) return null;
  if ((message.data.freeze === null) !== (kind === "staged" || kind === "cancel")) return null;
  try {
    const signed = verify(null, signedBytes(kind, parties, message.data.freeze), publicKey(parties[SIGNER[kind]].key), Buffer.from(message.data.signature, "base64url"));
    return signed ? message.data : null;
  } catch {
    return null;
  }
}

const offerBytes = ({ operation, source, target }: CloneParties, freeze: string, { bytes, sha256, password, token }: CopyOffer): Buffer =>
  Buffer.from(JSON.stringify(["seira clone copy v1", operation, source.installation, source.key, target.installation, target.key, freeze, bytes, sha256, password, token]));

export const signOffer = (parties: CloneParties, freeze: string, offer: CopyOffer, secret: string): SignedOffer =>
  ({ freeze, offer, signature: sign(null, offerBytes(parties, freeze, offer), privateKey(secret)).toString("base64url") });

/** The offer, when this operation's source signed it; null for any other. */
export function verifiedOffer(parties: CloneParties, value: unknown): SignedOffer | null {
  const read = signedOffer.safeParse(value);
  if (!read.success) return null;
  try {
    return verify(null, offerBytes(parties, read.data.freeze, read.data.offer), publicKey(parties.source.key), Buffer.from(read.data.signature, "base64url")) ? read.data : null;
  } catch {
    return null;
  }
}
