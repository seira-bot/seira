import { isKeyringRefusal } from "../../electron/keyring-refusal.mjs";
import { t } from "./i18n";

/** The line for a sign-in this computer refused because it has no system keyring, or null for any other failure. */
export function keyringRefusalLine(cause: unknown): string | null {
  return isKeyringRefusal(cause) ? t("accounts.keyringRequired") : null;
}

export function signInFailure(cause: unknown): "keyring" | "failed" {
  return isKeyringRefusal(cause) ? "keyring" : "failed";
}
