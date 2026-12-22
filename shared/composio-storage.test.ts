import { describe, expect, it } from "vitest";

import { composioStorageHost, composioUploadLink } from "./composio-storage.ts";

const R2 = `${"0a".repeat(16)}.r2.cloudflarestorage.com`;
const R2_EU = `${"0a".repeat(16)}.eu.r2.cloudflarestorage.com`;

describe("composioStorageHost", () => {
  it("accepts Composio's own storage, AWS S3 and Cloudflare R2 hosts", () => {
    for (const host of [
      "composio.dev", "storage.composio.dev", "S3.amazonaws.com", "s3.us-east-1.amazonaws.com", "s3-us-west-2.amazonaws.com",
      "bucket.s3.amazonaws.com", "my.bucket.s3.dualstack.us-east-1.amazonaws.com", "bucket.s3-accelerate.amazonaws.com",
      R2, `temp.${R2}`, `my.bucket.${R2}`, `temp.${R2_EU}`, R2.toUpperCase(),
    ]) expect(composioStorageHost(host), host).toBe(true);
  });

  it("refuses every other host", () => {
    for (const host of [
      "amazonaws.com", "s3.amazonaws.com.evil.test", "evil-s3.amazonaws.com", "evilcomposio.dev", "localhost", "127.0.0.1",
      ".s3.amazonaws.com", "s3-.amazonaws.com", "ec2.amazonaws.com", "bucket.sqs.amazonaws.com",
      "r2.cloudflarestorage.com", "eu.r2.cloudflarestorage.com", "temp.r2.cloudflarestorage.com", `${R2}.evil.test`, `evil${R2}`, `.${R2}`, `-.${R2}`,
      R2.replace(".r2.", ".eu.eu.r2."), R2.replace(".r2.", ".mars.r2."), "pub-0a0a.r2.dev", "cloudflarestorage.com", "worker.workers.dev",
    ]) expect(composioStorageHost(host), host).toBe(false);
  });

  it("answers an attack string in under 100 ms", () => {
    for (const host of [`s3-${"--".repeat(50_000)}.amazonaws.com`, `s3${".s3".repeat(50_000)}.amazonaws.com`, `${"a.".repeat(50_000)}${R2}`]) {
      const started = performance.now();
      expect(composioStorageHost(host)).toBe(false);
      expect(performance.now() - started).toBeLessThan(100);
    }
  });
});

describe("composioUploadLink", () => {
  it("takes a signed R2 link over HTTPS only, with no port and no sign-in in it", () => {
    expect(composioUploadLink(`https://temp.${R2}/projects/p/report.pdf?X-Amz-Signature=1`)?.hostname).toBe(`temp.${R2}`);
    for (const link of [`http://temp.${R2}/x`, `https://temp.${R2}:8443/x`, `https://user:pass@temp.${R2}/x`, `https://evil.test/${R2}`, `https://evil.test#@${R2}`]) {
      expect(composioUploadLink(link), link).toBeNull();
    }
  });
});
