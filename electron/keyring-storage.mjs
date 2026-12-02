import { COMPANION_ACCOUNT_TOKEN_FIELD, COMPANION_INSTALLATION_CREDENTIAL_FIELD } from "./companion-account-documents.mjs";
import { DESKTOP_COMPANION_FIELD } from "./desktop-companion-client.mjs";
import { MANAGED_COMPANION_TOKEN_FIELD } from "./managed-companion-tunnel.mjs";

export const ACCOUNT_RECORD_KEYS = Object.freeze([
  COMPANION_ACCOUNT_TOKEN_FIELD,
  COMPANION_INSTALLATION_CREDENTIAL_FIELD,
  MANAGED_COMPANION_TOKEN_FIELD,
  DESKTOP_COMPANION_FIELD,
]);

// Electron 43 on Linux: Chromium's fixed-key output starts with "v10", keyring output with "v11".
const KEYRING_PREFIX = "v11";

export function fixedKeyCiphertext(encrypted, platform = process.platform) {
  return platform === "linux" && Buffer.from(encrypted).subarray(0, 3).toString("latin1") === "v10";
}

export async function keyringEncryptionAvailable(safeStorage, platform = process.platform) {
  try {
    if (!(await safeStorage.isAsyncEncryptionAvailable())) return false;
    const probe = await safeStorage.encryptStringAsync("probe");
    if (!Buffer.isBuffer(probe) && !(probe instanceof Uint8Array)) return false;
    const output = Buffer.from(probe);
    if (output.length === 0) return false;
    if (platform !== "linux") return true;
    return output.subarray(0, KEYRING_PREFIX.length).toString("latin1") === KEYRING_PREFIX;
  } catch {
    return false;
  }
}

const present = (value) => value !== undefined && value !== null && value !== "";

export function accountRecordWriteRefusal(previousDocument, nextDocument, accountKeys = ACCOUNT_RECORD_KEYS) {
  return accountKeys.some((key) => {
    const next = nextDocument?.[key];
    return present(next) && JSON.stringify(next) !== JSON.stringify(previousDocument?.[key]);
  });
}

export function withAccountWriteGuard(derive, refusal) {
  return async (previous) => {
    const next = await derive(previous);
    if (accountRecordWriteRefusal(previous, next)) {
      const message = await refusal();
      if (message) throw new Error(message);
    }
    return next;
  };
}

export function withSignInRefusal(client, methods, refusal) {
  const gated = { ...client };
  for (const method of methods) {
    gated[method] = async (...args) => {
      const message = await refusal();
      if (message) throw new Error(message);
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
