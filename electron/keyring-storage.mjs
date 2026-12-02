// Electron 43 on Linux: Chromium's fixed-key output starts with "v10", keyring output with "v11".
export function fixedKeyCiphertext(encrypted, platform = process.platform) {
  return platform === "linux" && Buffer.from(encrypted).subarray(0, 3).toString("latin1") === "v10";
}

export async function keyringEncryptionAvailable(safeStorage, platform = process.platform) {
  if (!(await safeStorage.isAsyncEncryptionAvailable())) return false;
  try {
    return !fixedKeyCiphertext(await safeStorage.encryptStringAsync("probe"), platform);
  } catch {
    return false;
  }
}
