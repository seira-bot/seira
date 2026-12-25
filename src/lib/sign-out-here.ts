import { api } from "@/state/api";
import { forgetSignOut, keepSignOut } from "./pending-sign-out";
import { endSavedCopies, savedCopyOwner } from "./saved-copy-page";

const LOGOUT_WITHIN_MS = 10_000;

/** Signs this browser out of its server. What this device kept goes first, also when the server does not answer; the
 * server then hears of it as soon as it does. */
export async function signOutHere(): Promise<void> {
  const person = savedCopyOwner()?.person;
  await endSavedCopies();
  // Before it is asked: the app can be closed while a server that hangs is waited for.
  if (person) keepSignOut(person);
  await api("/api/auth/logout", { method: "POST", timeoutMs: LOGOUT_WITHIN_MS }).then(forgetSignOut, () => {});
  location.reload();
}
