import { api } from "@/state/api";
import { keepSignOut } from "./pending-sign-out";
import { endSavedCopies, savedCopyOwner } from "./saved-copy-page";

/** Signs this browser out of its server. What this device kept goes first, also when the server does not answer; the
 * server then hears of it as soon as it does. */
export async function signOutHere(): Promise<void> {
  const person = savedCopyOwner()?.person;
  await endSavedCopies();
  await api("/api/auth/logout", { method: "POST" }).catch(() => { if (person) keepSignOut(person); });
  location.reload();
}
