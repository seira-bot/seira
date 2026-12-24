import type { CipherSuite } from "@hpke/core";

let suite: Promise<CipherSuite> | undefined;

/** The one HPKE suite of this server: DHKEM P-256 with HKDF-SHA256, and AES-256-GCM. Loaded at first use. */
export const hpkeSuite = (): Promise<CipherSuite> => suite ??= import("@hpke/core").then(({ Aes256Gcm, CipherSuite, DhkemP256HkdfSha256, HkdfSha256 }) => new CipherSuite({
  kem: new DhkemP256HkdfSha256(),
  kdf: new HkdfSha256(),
  aead: new Aes256Gcm(),
}));

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** The bytes of one canonical, unpadded base64url string, or null. */
export const decodeBase64URL = (value: unknown, expectedBytes?: number): Uint8Array | null => {
  if (typeof value !== "string" || !BASE64URL.test(value)) return null;
  try {
    const decoded = Buffer.from(value, "base64url");
    if (
      (expectedBytes !== undefined && decoded.length !== expectedBytes) ||
      decoded.toString("base64url") !== value
    ) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
};
