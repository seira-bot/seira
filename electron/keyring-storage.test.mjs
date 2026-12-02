import { describe, expect, it } from "vitest";

import {
  ACCOUNT_RECORD_KEYS,
  accountRecordWriteRefusal,
  createKeyringRefusal,
  fixedKeyCiphertext,
  keyringEncryptionAvailable,
  withAccountWriteGuard,
  withSignInRefusal,
} from "./keyring-storage.mjs";
import { createSecureCredentialState } from "./secure-credential-state.mjs";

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
  it("is true only for v11 output on Linux", async () => {
    expect(await keyringEncryptionAvailable(store(v11), "linux")).toBe(true);
    expect(await keyringEncryptionAvailable(store(v10), "linux")).toBe(false);
  });

  it("refuses empty, unknown and malformed output on Linux", async () => {
    for (const output of [Buffer.alloc(0), Buffer.from("v12abc"), Buffer.from("xyz"), Buffer.from("v1"), "v11abc", null, undefined, {}]) {
      expect(await keyringEncryptionAvailable(store(output), "linux")).toBe(false);
    }
  });

  it("is false when encryption is unavailable", async () => {
    expect(await keyringEncryptionAvailable(store(v11, false), "linux")).toBe(false);
  });

  it("is false when the availability check throws", async () => {
    const broken = { isAsyncEncryptionAvailable: async () => { throw new Error("no"); }, encryptStringAsync: async () => v11 };
    expect(await keyringEncryptionAvailable(broken, "linux")).toBe(false);
    const syncBroken = { isAsyncEncryptionAvailable: () => { throw new Error("no"); }, encryptStringAsync: async () => v11 };
    expect(await keyringEncryptionAvailable(syncBroken, "linux")).toBe(false);
  });

  it("is false when encryption throws", async () => {
    const broken = { isAsyncEncryptionAvailable: async () => true, encryptStringAsync: async () => { throw new Error("no"); } };
    expect(await keyringEncryptionAvailable(broken, "linux")).toBe(false);
    expect(await keyringEncryptionAvailable(broken, "darwin")).toBe(false);
  });

  it("accepts any non-empty output on other platforms", async () => {
    expect(await keyringEncryptionAvailable(store(v10), "darwin")).toBe(true);
    expect(await keyringEncryptionAvailable(store(Buffer.alloc(0)), "win32")).toBe(false);
  });
});

describe("createKeyringRefusal", () => {
  const message = () => "keyring needed";
  it("refuses on Linux without a keyring only", async () => {
    expect(await createKeyringRefusal({ safeStorage: store(v10), platform: "linux", message })()).toBe("keyring needed");
    expect(await createKeyringRefusal({ safeStorage: store(v11), platform: "linux", message })()).toBeNull();
    expect(await createKeyringRefusal({ safeStorage: store(v10), platform: "darwin", message })()).toBeNull();
  });
});

describe("accountRecordWriteRefusal", () => {
  const [token] = ACCOUNT_RECORD_KEYS;
  it("flags an added or changed account record", () => {
    expect(accountRecordWriteRefusal({}, { [token]: "a" })).toBe(true);
    expect(accountRecordWriteRefusal({ [token]: "a" }, { [token]: "b" })).toBe(true);
    expect(accountRecordWriteRefusal({}, { desktopCompanionRemote: { token: "x" } })).toBe(true);
  });

  it("lets a removal, an unchanged record and a provider key through", () => {
    expect(accountRecordWriteRefusal({ [token]: "a" }, {})).toBe(false);
    expect(accountRecordWriteRefusal({ [token]: "a" }, { [token]: "a", other: 1 })).toBe(false);
    expect(accountRecordWriteRefusal({ [token]: "a" }, { [token]: "a", openaiApiKey: "k" })).toBe(false);
    expect(accountRecordWriteRefusal({ openaiApiKey: "a" }, { openaiApiKey: "b" })).toBe(false);
    expect(accountRecordWriteRefusal({}, { [token]: "" })).toBe(false);
  });
});

describe("saving credentials without a keyring", () => {
  const [token, credential] = ACCOUNT_RECORD_KEYS;
  const fixture = (initial, refusal) => {
    let file = JSON.stringify(initial);
    const state = createSecureCredentialState(initial, async (document) => { file = JSON.stringify(document); });
    const update = (derive) => state.update(withAccountWriteGuard(derive, refusal));
    return { state, update, file: () => JSON.parse(file) };
  };
  const without = async () => "keyring needed";
  const withKeyring = async () => null;

  it("refuses a background account update and leaves the file unchanged", async () => {
    const { update, file, state } = fixture({ [token]: "old", [credential]: "cred-1", openaiApiKey: "k" }, without);
    await expect(update((document) => ({ ...document, [credential]: "cred-2" }))).rejects.toThrow("keyring needed");
    expect(file()).toEqual({ [token]: "old", [credential]: "cred-1", openaiApiKey: "k" });
    expect(state.read()[credential]).toBe("cred-1");
  });

  it("refuses a restored session that writes a new account token", async () => {
    const { update, file } = fixture({}, without);
    await expect(update((document) => ({ ...document, [token]: "fresh" }))).rejects.toThrow("keyring needed");
    expect(file()).toEqual({});
  });

  it("still saves a provider key change", async () => {
    const { update, file } = fixture({ [token]: "old" }, without);
    await update((document) => ({ ...document, anthropicApiKey: "sk" }));
    expect(file()).toEqual({ [token]: "old", anthropicApiKey: "sk" });
  });

  it("still saves a sign-out", async () => {
    const { update, file } = fixture({ [token]: "old", openaiApiKey: "k" }, without);
    await update(({ [token]: _removed, ...rest }) => rest);
    expect(file()).toEqual({ openaiApiKey: "k" });
  });

  it("keeps a record saved before the check readable and unchanged", async () => {
    const { update, file, state } = fixture({ [token]: "old", openaiApiKey: "k" }, without);
    expect(state.read()[token]).toBe("old");
    await update((document) => ({ ...document, companionEndpointPaused: true }));
    expect(file()).toEqual({ [token]: "old", openaiApiKey: "k", companionEndpointPaused: true });
  });

  it("saves an account update once a keyring is on", async () => {
    const { update, file } = fixture({ [token]: "old", openaiApiKey: "k" }, withKeyring);
    await update((document) => ({ ...document, [token]: "new" }));
    expect(file()).toEqual({ [token]: "new", openaiApiKey: "k" });
  });
});

describe("withSignInRefusal", () => {
  const client = { begin: async () => "began", state: () => "idle" };

  it("throws the refusal before the method runs", async () => {
    let ran = false;
    const gated = withSignInRefusal({ ...client, begin: async () => { ran = true; } }, ["begin"], async () => "keyring needed");
    await expect(gated.begin()).rejects.toThrow("keyring needed");
    expect(ran).toBe(false);
    expect(gated.state()).toBe("idle");
  });

  it("passes calls through when a keyring is on", async () => {
    expect(await withSignInRefusal(client, ["begin"], async () => null).begin()).toBe("began");
  });
});
