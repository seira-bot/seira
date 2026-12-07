export const CLOUD_SIGNED_HEADERS = {
  machine: "x-seira-cloud-machine",
  timestamp: "x-seira-cloud-timestamp",
  nonce: "x-seira-cloud-nonce",
  signature: "x-seira-cloud-signature",
} as const;

export interface CloudSignedParts {
  machineId?: string;
  timestamp: string;
  nonce: string;
  /** The full header value, `v1=<hmac>`. */
  signature: string;
}

export function cloudSignedHeaders(parts: CloudSignedParts): Record<string, string> {
  const out: Record<string, string> = {};
  if (parts.machineId !== undefined) out[CLOUD_SIGNED_HEADERS.machine] = parts.machineId;
  out[CLOUD_SIGNED_HEADERS.timestamp] = parts.timestamp;
  out[CLOUD_SIGNED_HEADERS.nonce] = parts.nonce;
  out[CLOUD_SIGNED_HEADERS.signature] = parts.signature;
  return out;
}

export interface CloudSignedRead {
  machineId: string | undefined;
  timestamp: string | undefined;
  nonce: string | undefined;
  signature: string | undefined;
}

export function readCloudSigned(get: (name: string) => string | undefined | null): CloudSignedRead {
  const pick = (key: keyof typeof CLOUD_SIGNED_HEADERS) => get(CLOUD_SIGNED_HEADERS[key]) ?? undefined;
  return { machineId: pick("machine"), timestamp: pick("timestamp"), nonce: pick("nonce"), signature: pick("signature") };
}
