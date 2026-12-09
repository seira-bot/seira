import { describe, expect, it } from "vitest";

import { cloudRequestSignature, signedHeaders } from "../src/home-health.ts";

describe("signedHeaders", () => {
  it("sends each value under x-seira-cloud-*, signed over the request", () => {
    const secret = "S".repeat(43), now = 1_793_183_627_000;
    const headers = signedHeaders(secret, "GET", "/api/cloud/health", "", now);
    const timestamp = "1793183627", nonce = headers["x-seira-cloud-nonce"]!;
    expect(headers["x-seira-cloud-timestamp"]).toBe(timestamp);
    expect(headers["x-seira-cloud-signature"]).toBe(`v1=${cloudRequestSignature(secret, timestamp, nonce, "GET", "/api/cloud/health", "")}`);
    expect(Object.keys(headers).sort()).toEqual(["x-seira-cloud-nonce", "x-seira-cloud-signature", "x-seira-cloud-timestamp"]);
  });
});
