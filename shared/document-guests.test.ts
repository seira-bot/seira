import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";

import { GUEST_EDITING, startsPrivateKey } from "./document-guests.ts";

const NAME = "Let people edit";

it("is in the feature list and the docs only while the constant is on", async () => {
  const { APP_FEATURES } = await import("./app-features.ts");
  expect(JSON.stringify(APP_FEATURES).includes(NAME)).toBe(GUEST_EDITING);
  expect(readFileSync(new URL("../apps/docs/content/docs/features/documents.mdx", import.meta.url), "utf8").includes(NAME)).toBe(GUEST_EDITING);
});

it("is found by a bot that looks it up once the constant is on", async () => {
  vi.resetModules();
  vi.doMock("./document-guests.ts", () => ({ GUEST_EDITING: true }));
  const { APP_FEATURES, APP_FEATURE_DOES_MAX } = await import("./app-features.ts");
  const feature = APP_FEATURES.find((one) => one.id === "document-guests")!;
  expect(feature.name).toContain(NAME);
  expect(feature.does.length).toBeLessThanOrEqual(APP_FEATURE_DOES_MAX);
  vi.doUnmock("./document-guests.ts");
});

it("knows the first line of a private key", () => {
  for (const text of ["-----BEGIN PRIVATE KEY-----", "-----BEGIN RSA PRIVATE KEY-----", "-----BEGIN OPENSSH PRIVATE KEY-----"]) expect(startsPrivateKey(text), text).toBe(true);
  for (const text of ["-----BEGIN PUBLIC KEY-----", "a private key"]) expect(startsPrivateKey(text), text).toBe(false);
});
