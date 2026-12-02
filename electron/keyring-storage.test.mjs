import { describe, expect, it } from "vitest";

import { fixedKeyCiphertext, keyringEncryptionAvailable } from "./keyring-storage.mjs";

const v10 = Buffer.from("v10abcdef");
const v11 = Buffer.from("v11abcdef");
const store = (output, available = true) => ({
  isAsyncEncryptionAvailable: async () => available,
  encryptStringAsync: async () => output,
});

describe("fixedKeyCiphertext", () => {
  it("flags v10 output on Linux only", () => {
    expect(fixedKeyCiphertext(v10, "linux")).toBe(true);
    expect(fixedKeyCiphertext(v11, "linux")).toBe(false);
    expect(fixedKeyCiphertext(v10, "darwin")).toBe(false);
    expect(fixedKeyCiphertext(Buffer.from("v1"), "linux")).toBe(false);
  });
});

describe("keyringEncryptionAvailable", () => {
  it("is true for keyring output and false for fixed-key output on Linux", async () => {
    expect(await keyringEncryptionAvailable(store(v11), "linux")).toBe(true);
    expect(await keyringEncryptionAvailable(store(v10), "linux")).toBe(false);
  });

  it("is false when encryption is unavailable or the probe throws", async () => {
    expect(await keyringEncryptionAvailable(store(v11, false), "linux")).toBe(false);
    const broken = { isAsyncEncryptionAvailable: async () => true, encryptStringAsync: async () => { throw new Error("no"); } };
    expect(await keyringEncryptionAvailable(broken, "linux")).toBe(false);
  });

  it("ignores the prefix on other platforms", async () => {
    expect(await keyringEncryptionAvailable(store(v10), "darwin")).toBe(true);
  });
});
