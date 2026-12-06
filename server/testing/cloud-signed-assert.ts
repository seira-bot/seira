import { expect } from "vitest";

import { CLOUD_SIGNED_HEADERS } from "../cloud-signed-headers.ts";

/** A signed request carries every `x-seira-cloud-*` header and no header with another prefix. */
export function expectCloudSignedNames(headers: Record<string, string>, options: { machine?: boolean } = { machine: true }): void {
  const keys = (options.machine === false ? ["timestamp", "nonce", "signature"] : ["machine", "timestamp", "nonce", "signature"]) as Array<keyof typeof CLOUD_SIGNED_HEADERS>;
  for (const key of keys) expect(headers[CLOUD_SIGNED_HEADERS[key]]).toBeTruthy();
  expect(Object.keys(headers).filter((name) => /-cloud-(machine|timestamp|nonce|signature)$/u.test(name) && !name.startsWith("x-seira-cloud-"))).toEqual([]);
  expect(headers[CLOUD_SIGNED_HEADERS.signature]).toMatch(/^v1=/);
}
