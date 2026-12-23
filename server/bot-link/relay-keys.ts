// What opens a relay session for a link between two servers, derived from the hash of the invite's code or of the link's
// token. Security invariant: the labels differ from each other and from a phone's (companion/src/e2e/credentials.ts), so
// no value made for one use opens a session of another.
import { hmacSha256 } from "../../companion/src/e2e/credentials.ts";

export type LinkSecret = "invite" | "link";

const LABELS = {
  invite: { psk: "seira-link invite psk v1", admission: "seira-link invite admission v1" },
  link: { psk: "seira-link psk v1", admission: "seira-link admission v1" },
} as const satisfies Record<LinkSecret, { psk: string; admission: string }>;

const derive = (secretHash: Uint8Array, label: string, bound: Uint8Array): Buffer => hmacSha256(secretHash, Buffer.concat([Buffer.from(label, "utf8"), bound]));

export const linkPsk = (kind: LinkSecret, secretHash: Uint8Array, keyId: Uint8Array): Buffer => derive(secretHash, LABELS[kind].psk, keyId);
export const linkAdmission = (kind: LinkSecret, secretHash: Uint8Array, hostId: Uint8Array): Buffer => derive(secretHash, LABELS[kind].admission, hostId);
