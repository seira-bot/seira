import type { PasskeyStore } from "./passkeys.ts";
import type { SessionRegistry } from "./sessions.ts";

export interface PreviousOwner {
  sessions: Pick<SessionRegistry, "list" | "revokeAll">;
  passkeys: Pick<PasskeyStore, "owners" | "forget">;
  signInList: {
    /** Set in the environment, so config.json does not decide. */
    fixed(): boolean;
    /** Throws when config.json cannot be read or written. */
    clear(): void;
    empty(): boolean;
  };
  /** Ends the work that only the previous owner's approval allows. Throws when some of it could not be ended. */
  endApproved(): void;
  cleared(): void;
  log(line: string): void;
}

/** Ends every way in that the previous owner had on this server: the sign-in list, passkeys, open codes, and all sessions
 * (browsers, paired devices, access tokens), and what runs on their approval. The list goes first, so nobody can sign in again behind the rest. */
export function clearPreviousOwner({ sessions, passkeys, signInList, endApproved, cleared, log }: PreviousOwner): "cleared" | "failed" | "fixed-list" {
  if (signInList.fixed()) return "fixed-list";
  try {
    // Not only when it looks empty: a config.json with a mistake in it reads as empty and can still name people.
    signInList.clear();
    passkeys.forget(passkeys.owners());
    sessions.revokeAll();
    endApproved();
  } catch (error) {
    log(`owner hand-off: the previous owner's access could not be ended: ${error instanceof Error ? error.message : String(error)}`);
    return "failed";
  }
  if (!signInList.empty() || passkeys.owners().length > 0 || sessions.list().length > 0) return "failed";
  cleared();
  return "cleared";
}
