import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createCloudAccountStore } from "./cloud-account.mjs";
import { isKeyringRefusal, KEYRING_REFUSAL } from "./keyring-refusal.mjs";
import {
  ACCOUNT_RECORD_KEYS,
  accountRecordWriteRefusal,
  createCredentialFileWriter,
  createKeyringRefusal,
  keyringCiphertext,
  keyringEncryption,
  keyringEncryptionAvailable,
  requireKeyring,
  withSignInRefusal,
} from "./keyring-storage.mjs";
import { createManagedDesktopStore } from "./managed-desktop.mjs";
import { createSecureCredentialState } from "./secure-credential-state.mjs";

const v10 = Buffer.from("v10abcdef");
const v11 = Buffer.from("v11abcdef");
const store = (output, available = true) => ({
  isAsyncEncryptionAvailable: async () => available,
  encryptStringAsync: async () => output,
});
const message = () => "keyring needed";
const refused = (error) => isKeyringRefusal(error) && error.message === "keyring needed";

/** A safeStorage whose keyring can go away between two calls: each call takes the next prefix, the last one repeats. */
function changingKeyring(...prefixes) {
  const queue = [...prefixes];
  return {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (text) => Buffer.from(`${queue.length > 1 ? queue.shift() : queue[0]}${text}`),
    prefix(next) { queue.splice(0, queue.length, next); },
  };
}
const decrypt = async (encrypted) => Buffer.from(encrypted).subarray(3).toString("utf8");

const folders = [];
const tempFile = (name) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "seira-keyring-"));
  folders.push(folder);
  return path.join(folder, name);
};
afterEach(() => { for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true }); });

describe("keyringCiphertext", () => {
  it("accepts only v11 output on Linux", () => {
    expect(keyringCiphertext(v11, "linux")).toBe(true);
    for (const output of [v10, Buffer.from("v12abc"), Buffer.from("v1"), Buffer.alloc(0), "v11abc", null, undefined, {}]) {
      expect(keyringCiphertext(output, "linux")).toBe(false);
    }
  });

  it("accepts any non-empty output on other platforms", () => {
    expect(keyringCiphertext(v10, "darwin")).toBe(true);
    expect(keyringCiphertext(Buffer.alloc(0), "win32")).toBe(false);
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

  it("is false when encryption is unavailable or throws", async () => {
    expect(await keyringEncryptionAvailable(store(v11, false), "linux")).toBe(false);
    const broken = { isAsyncEncryptionAvailable: async () => { throw new Error("no"); }, encryptStringAsync: async () => v11 };
    expect(await keyringEncryptionAvailable(broken, "linux")).toBe(false);
    const syncBroken = { isAsyncEncryptionAvailable: () => { throw new Error("no"); }, encryptStringAsync: async () => v11 };
    expect(await keyringEncryptionAvailable(syncBroken, "linux")).toBe(false);
    const failing = { isAsyncEncryptionAvailable: async () => true, encryptStringAsync: async () => { throw new Error("no"); } };
    expect(await keyringEncryptionAvailable(failing, "linux")).toBe(false);
    expect(await keyringEncryptionAvailable(failing, "darwin")).toBe(false);
  });

  it("accepts any non-empty output on other platforms", async () => {
    expect(await keyringEncryptionAvailable(store(v10), "darwin")).toBe(true);
    expect(await keyringEncryptionAvailable(store(Buffer.alloc(0)), "win32")).toBe(false);
  });
});

describe("createKeyringRefusal", () => {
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
    expect(accountRecordWriteRefusal({ [token]: "a" }, { [token]: "a", openaiApiKey: "k" })).toBe(false);
    expect(accountRecordWriteRefusal({ openaiApiKey: "a" }, { openaiApiKey: "b" })).toBe(false);
    expect(accountRecordWriteRefusal({}, { [token]: "" })).toBe(false);
  });
});

describe("the credential document at the moment it is stored", () => {
  const [token, credential] = ACCOUNT_RECORD_KEYS;
  const fixture = ({ stored = null, storedAs = "v11", prefixes = ["v11"], platform = "linux" } = {}) => {
    const file = tempFile("credentials.bin");
    if (stored) fs.writeFileSync(file, Buffer.from(`${storedAs}${JSON.stringify(stored)}`));
    const safeStorage = changingKeyring(...prefixes);
    const writer = createCredentialFileWriter({ file, encrypt: (text) => safeStorage.encryptStringAsync(text), message, platform });
    const state = createSecureCredentialState(writer.adopt(stored ?? {}), writer.write);
    const bytes = () => fs.readFileSync(file);
    const document = () => JSON.parse(bytes().subarray(3).toString("utf8"));
    return { file, safeStorage, state, bytes, document };
  };

  it("refuses a new account record stored as fixed-key output and keeps the previous file", async () => {
    const { state, bytes, safeStorage } = fixture({ stored: { openaiApiKey: "k" } });
    safeStorage.prefix("v10");
    const before = bytes();
    const error = await state.update((document) => ({ ...document, [token]: "fresh" })).catch((caught) => caught);
    expect(refused(error)).toBe(true);
    expect(error.name).toBe(KEYRING_REFUSAL);
    expect(bytes()).toEqual(before);
    expect(state.read()).toEqual({ openaiApiKey: "k" });
  });

  it("refuses a background update when the keyring goes away between two writes", async () => {
    const { state, bytes, document, safeStorage } = fixture({ stored: { [token]: "old", [credential]: "cred-1" }, prefixes: ["v11", "v10"] });
    await state.update((current) => ({ ...current, [credential]: "cred-2" }));
    expect(bytes().subarray(0, 3).toString()).toBe("v11");
    const before = bytes();
    await expect(state.update((current) => ({ ...current, [credential]: "cred-3" }))).rejects.toSatisfy(refused);
    expect(bytes()).toEqual(before);
    expect(document()[credential]).toBe("cred-2");
    safeStorage.prefix("v11");
    await state.update((current) => ({ ...current, [credential]: "cred-3" }));
    expect(document()[credential]).toBe("cred-3");
  });

  it("never rewrites a keyring-encrypted account record as fixed-key output, even for a provider key", async () => {
    const { state, bytes, safeStorage } = fixture({ stored: { [token]: "old" }, storedAs: "v11" });
    safeStorage.prefix("v10");
    const before = bytes();
    await expect(state.update((document) => ({ ...document, anthropicApiKey: "sk" }))).rejects.toSatisfy(refused);
    expect(bytes()).toEqual(before);
  });

  it("still saves a document that holds no account record without a keyring", async () => {
    const { state, document, bytes } = fixture({ stored: { openaiApiKey: "k" }, storedAs: "v10", prefixes: ["v10"] });
    await state.update((current) => ({ ...current, anthropicApiKey: "sk" }));
    expect(bytes().subarray(0, 3).toString()).toBe("v10");
    expect(document()).toEqual({ openaiApiKey: "k", anthropicApiKey: "sk" });
  });

  it("writes back a record saved before the check unchanged, so the desktop keeps working", async () => {
    const { state, document } = fixture({ stored: { [token]: "old", openaiApiKey: "k" }, storedAs: "v10", prefixes: ["v10"] });
    expect(state.read()[token]).toBe("old");
    await state.update((current) => ({ ...current, anthropicApiKey: "sk" }));
    expect(document()).toEqual({ [token]: "old", openaiApiKey: "k", anthropicApiKey: "sk" });
  });

  it("changes a record saved before the check only with a keyring, then stores it as keyring output", async () => {
    const { state, document, bytes, safeStorage } = fixture({ stored: { [token]: "old" }, storedAs: "v10", prefixes: ["v10"] });
    const before = bytes();
    await expect(state.update((current) => ({ ...current, [token]: "new" }))).rejects.toSatisfy(refused);
    expect(bytes()).toEqual(before);
    safeStorage.prefix("v11");
    await state.update((current) => ({ ...current, [token]: "new" }));
    expect(bytes().subarray(0, 3).toString()).toBe("v11");
    expect(document()).toEqual({ [token]: "new" });
  });

  it("refuses the weaker rewrite and keeps the stored file when its format is unknown or the file is missing", async () => {
    const unknown = fixture({ stored: { [token]: "old", openaiApiKey: "k" }, storedAs: "", prefixes: ["v10"] });
    const before = unknown.bytes();
    await expect(unknown.state.update((current) => ({ ...current, anthropicApiKey: "sk" }))).rejects.toSatisfy(refused);
    expect(unknown.bytes()).toEqual(before);
    const file = tempFile("credentials.bin");
    const safeStorage = changingKeyring("v10");
    const writer = createCredentialFileWriter({ file, encrypt: (text) => safeStorage.encryptStringAsync(text), message, platform: "linux" });
    const state = createSecureCredentialState(writer.adopt({ [token]: "old" }), writer.write);
    await expect(state.update((current) => ({ ...current, anthropicApiKey: "sk" }))).rejects.toSatisfy(refused);
    expect(fs.existsSync(file)).toBe(false);
  });

  it("refuses the weaker rewrite and keeps the stored file when the storage check cannot read it", async () => {
    const file = tempFile("credentials.bin");
    fs.writeFileSync(file, Buffer.from(`v10${JSON.stringify({ [token]: "old" })}`));
    const before = fs.readFileSync(file);
    const unreadable = {
      ...fs,
      readFileSync: (target, ...rest) => {
        if (target === file) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
        return fs.readFileSync(target, ...rest);
      },
    };
    const safeStorage = changingKeyring("v10");
    const writer = createCredentialFileWriter({ file, encrypt: (text) => safeStorage.encryptStringAsync(text), message, platform: "linux", fs: unreadable });
    const state = createSecureCredentialState(writer.adopt({ [token]: "old" }), writer.write);
    await expect(state.update((current) => ({ ...current, anthropicApiKey: "sk" }))).rejects.toSatisfy(refused);
    expect(fs.readFileSync(file)).toEqual(before);
  });

  it("still saves a sign-out without a keyring", async () => {
    const { state, document } = fixture({ stored: { [token]: "old", openaiApiKey: "k" }, storedAs: "v10", prefixes: ["v10"] });
    await state.update(({ [token]: _removed, ...rest }) => rest);
    expect(document()).toEqual({ openaiApiKey: "k" });
  });

  it("keeps today's behaviour outside Linux", async () => {
    const { state, document } = fixture({ prefixes: ["v10"], platform: "darwin" });
    await state.update((current) => ({ ...current, [token]: "fresh" }));
    expect(document()).toEqual({ [token]: "fresh" });
  });
});

describe("Cloud and organization records at the moment they are stored", () => {
  const record = (id) => ({ token: `omc_${id}`, account: { id } });
  for (const [name, create] of [["Cloud account", createCloudAccountStore], ["organization", createManagedDesktopStore]]) {
    it(`refuses a ${name} record stored as fixed-key output after the probe passed, and keeps the previous file`, async () => {
      const file = tempFile("record.bin");
      const safeStorage = changingKeyring("v11", "v11", "v11", "v10");
      const saved = create({ file, encryption: keyringEncryption({ safeStorage, decrypt, message, platform: "linux" }) });
      await saved.write(record("a"));
      const before = fs.readFileSync(file);
      await expect(saved.write(record("b"))).rejects.toSatisfy(refused);
      expect(fs.readFileSync(file)).toEqual(before);
      safeStorage.prefix("v11");
      expect(await saved.read()).toEqual(record("a"));
    });

    it(`says how to turn on a keyring when a ${name} record cannot be stored, and still forgets one`, async () => {
      const file = tempFile("record.bin");
      const safeStorage = changingKeyring("v11");
      const saved = create({ file, encryption: keyringEncryption({ safeStorage, decrypt, message, platform: "linux" }) });
      await saved.write(record("a"));
      safeStorage.prefix("v10");
      await expect(saved.write(record("b"))).rejects.toSatisfy(refused);
      await saved.write(null);
      expect(fs.existsSync(file)).toBe(false);
    });
  }

  it("keeps the keychain wording outside Linux", async () => {
    const saved = createManagedDesktopStore({ file: tempFile("record.bin"), encryption: keyringEncryption({ safeStorage: store(v10, false), decrypt, message, platform: "darwin" }) });
    const error = await saved.write(record("a")).catch((caught) => caught);
    expect(isKeyringRefusal(error)).toBe(false);
    expect(error.message).toBe("Unlock your system keychain, then try again.");
  });
});

describe("withSignInRefusal", () => {
  const client = { begin: async () => "began", state: () => "idle" };

  it("throws the refusal, named for the page, before the method runs", async () => {
    let ran = false;
    const gated = withSignInRefusal({ ...client, begin: async () => { ran = true; } }, ["begin"], async () => "keyring needed");
    await expect(gated.begin()).rejects.toSatisfy(refused);
    expect(ran).toBe(false);
    expect(gated.state()).toBe("idle");
  });

  it("passes calls through when a keyring is on", async () => {
    expect(await withSignInRefusal(client, ["begin"], async () => null).begin()).toBe("began");
    await expect(requireKeyring(async () => null)).resolves.toBeUndefined();
  });
});

describe("isKeyringRefusal", () => {
  it("knows the refusal after it crossed IPC as text, and nothing else", () => {
    expect(isKeyringRefusal(new Error(`Error invoking remote method 'cloud-account:begin': ${KEYRING_REFUSAL}: Turn on a keyring`))).toBe(true);
    expect(isKeyringRefusal(new Error(`${KEYRING_REFUSAL}: Turn on a keyring`))).toBe(true);
    expect(isKeyringRefusal(new Error("Error invoking remote method 'cloud-account:begin': Error: Turn on a keyring"))).toBe(false);
    expect(isKeyringRefusal(new Error(`Something else ${KEYRING_REFUSAL}: here`))).toBe(false);
    expect(isKeyringRefusal(null)).toBe(false);
  });
});
