// Electron 43 rejects ipcRenderer.invoke with "Error invoking remote method '<channel>': " and `${error}`, so the name reaches the page.
export const KEYRING_REFUSAL = "KeyringRequired";
const CROSSED_IPC = new RegExp(`^(?:Error invoking remote method '[^']*': )?${KEYRING_REFUSAL}: `);

export function keyringRefusalError(message) {
  return Object.assign(new Error(message), { name: KEYRING_REFUSAL });
}

export function isKeyringRefusal(cause) {
  if (cause?.name === KEYRING_REFUSAL) return true;
  return typeof cause?.message === "string" && CROSSED_IPC.test(cause.message);
}
