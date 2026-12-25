import { api } from "@/state/api";
import { endSavedCopies } from "./saved-copy-page";

/** Signs this browser out of its server. What this device kept goes first, also when the server does not answer. */
export async function signOutHere(): Promise<void> {
  await endSavedCopies();
  await api("/api/auth/logout", { method: "POST" }).catch(() => {});
  location.reload();
}
