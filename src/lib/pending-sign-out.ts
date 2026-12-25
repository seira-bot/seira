import { savedOwnerOf } from "./saved-copy";
import type { SessionState } from "./session";

/** A sign-out that the server did not hear. The browser still holds that session's cookie, and only the server can end it. */
const PENDING = "seira.sign-out-pending";

/** `person` names the one session that was signed out, so a later sign-in is never ended by this. */
export function keepSignOut(person: string): void {
  try { localStorage.setItem(PENDING, person); } catch { }
}

/** What the server says about this page's session, after a sign-out that it did not hear is made up for. */
export async function finishSignOut(session: SessionState): Promise<SessionState> {
  let pending: string | null = null;
  try { pending = localStorage.getItem(PENDING); } catch { }
  if (!pending || session.kind === "unreachable" || session.kind === "loopback") return session;
  const forget = () => { try { localStorage.removeItem(PENDING); } catch { } };
  if (savedOwnerOf(session)?.person !== pending) { forget(); return session; }
  const heard = await fetch("/api/auth/logout", { method: "POST", headers: { "content-type": "application/json" } }).then((res) => res.ok, () => false);
  if (heard) forget();
  return { kind: "unauthenticated", error: "" };
}
