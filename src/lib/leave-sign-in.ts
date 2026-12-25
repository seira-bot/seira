import { endSavedCopies, savedCopiesHere } from "./saved-copy-page";

/** After a sign-in. What this address kept can be another person's: it goes before the next page can show it. */
export function leaveSignIn(to: string): void {
  if (savedCopiesHere()) void endSavedCopies().then(() => location.replace(to));
  else location.replace(to);
}
