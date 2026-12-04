import nodeFs from "node:fs";
import path from "node:path";
import { COMPANION_ACCOUNT_TOKEN_FIELD, COMPANION_INSTALLATION_CREDENTIAL_FIELD } from "./companion-account-documents.mjs";
import { DESKTOP_COMPANION_FIELD } from "./desktop-companion-client.mjs";
import { keyringRefusalError } from "./keyring-refusal.mjs";
import { MANAGED_COMPANION_TOKEN_FIELD } from "./managed-companion-tunnel.mjs";

export const ACCOUNT_RECORD_KEYS = Object.freeze([
  COMPANION_ACCOUNT_TOKEN_FIELD,
  COMPANION_INSTALLATION_CREDENTIAL_FIELD,
  MANAGED_COMPANION_TOKEN_FIELD,
  DESKTOP_COMPANION_FIELD,
]);

// Electron 43 on Linux: Chromium's fixed-key output starts with "v10", keyring output with "v11".
const KEYRING_PREFIX = "v11";
const FIXED_KEY_PREFIX = "v10";

export function keyringCiphertext(encrypted, platform = process.platform) {
  if (!Buffer.isBuffer(encrypted) && !(encrypted instanceof Uint8Array)) return false;
  const output = Buffer.from(encrypted);
  if (output.length === 0) return false;
  return platform !== "linux" || output.subarray(0, KEYRING_PREFIX.length).toString("latin1") === KEYRING_PREFIX;
}

export async function keyringEncryptionAvailable(safeStorage, platform = process.platform) {
  try {
    if (!(await safeStorage.isAsyncEncryptionAvailable())) return false;
    return keyringCiphertext(await safeStorage.encryptStringAsync("probe"), platform);
  } catch {
    return false;
  }
}

function fixedKeyCiphertext(stored) {
  const output = Buffer.from(stored);
  return output.length > FIXED_KEY_PREFIX.length && output.subarray(0, FIXED_KEY_PREFIX.length).toString("latin1") === FIXED_KEY_PREFIX;
}

const present = (value) => value !== undefined && value !== null && value !== "";

export function accountRecordWriteRefusal(previousDocument, nextDocument, accountKeys = ACCOUNT_RECORD_KEYS) {
  return accountKeys.some((key) => {
    const next = nextDocument?.[key];
    return present(next) && JSON.stringify(next) !== JSON.stringify(previousDocument?.[key]);
  });
}

export async function requireKeyring(refusal) {
  const message = await refusal();
  if (message) throw keyringRefusalError(message);
}

export function withSignInRefusal(client, methods, refusal) {
  const gated = { ...client };
  for (const method of methods) {
    gated[method] = async (...args) => {
      await requireKeyring(refusal);
      return client[method](...args);
    };
  }
  return gated;
}

export function createKeyringRefusal({ safeStorage, platform = process.platform, message }) {
  return async () => {
    if (platform !== "linux" || (await keyringEncryptionAvailable(safeStorage, platform))) return null;
    return message();
  };
}

/**
 * Security: the only writer of the credential document. On Linux it checks the bytes it is about to store. Output that is
 * not keyring output may hold an account record only when the record is unchanged and the stored file is read and proven to
 * be fixed-key output: a record saved before this check stays usable. A keyring-encrypted record, or a stored file that is
 * missing, cannot be read or has an unknown format, is never rewritten in a weaker form. A refused write throws before the
 * stored file is replaced.
 */
export function createCredentialFileWriter({ file, encrypt, message, platform = process.platform, fs = nodeFs, accountKeys = ACCOUNT_RECORD_KEYS }) {
  let committed = {};
  const storedAsFixedKey = () => {
    try { return fixedKeyCiphertext(fs.readFileSync(file)); } catch { return false; }
  };
  return {
    adopt(document) {
      committed = structuredClone(document ?? {});
      return document;
    },
    async write(document) {
      const encrypted = await encrypt(JSON.stringify(document));
      if (platform === "linux" && !keyringCiphertext(encrypted, platform) && accountKeys.some((key) => present(document?.[key])) &&
          (accountRecordWriteRefusal(committed, document, accountKeys) || !storedAsFixedKey())) {
        throw keyringRefusalError(message());
      }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temporary = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, encrypted, { mode: 0o600 });
      fs.renameSync(temporary, file);
      committed = structuredClone(document);
    },
  };
}

/** Security: Cloud and organization records are account records only, so on Linux each one is stored as keyring output or not at all. */
export function keyringEncryption({ safeStorage, decrypt, message, platform = process.platform }) {
  return {
    available: () => keyringEncryptionAvailable(safeStorage, platform),
    refusal: () => (platform === "linux" ? keyringRefusalError(message()) : null),
    async encrypt(value) {
      const encrypted = await safeStorage.encryptStringAsync(value);
      if (platform === "linux" && !keyringCiphertext(encrypted, platform)) throw keyringRefusalError(message());
      return encrypted;
    },
    decrypt,
  };
}
