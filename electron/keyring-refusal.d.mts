/** The error name main gives a sign-in or account record write it refuses on Linux without a system keyring. */
export const KEYRING_REFUSAL: "KeyringRequired";
export function keyringRefusalError(message: string): Error;
/** True for that refusal, also after it crossed IPC as text. */
export function isKeyringRefusal(cause: unknown): boolean;
