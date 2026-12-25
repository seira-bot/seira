import { openedWithKeptFiles } from "./app-files";
import { savedOwnerOf, type SavedOwner } from "./saved-copy";
import { confirmSavedOwner, showCopyWithoutServer } from "./saved-copy-page";
import { noteServerDown, onLiveData, onServerBack, serverDown } from "./server-answer";
import { readSessionState, type SessionState } from "./session";
import { noteSessionEnded } from "./session-ended";

/** How long the server has to say who is signed in before this page shows its saved copy without that answer. */
export const SESSION_WITHIN_MS = 1_500;

export type Opening = { session: SessionState; withoutServer?: undefined } | { session?: undefined; withoutServer: SavedOwner };

/** Who is signed in, as the server says it. A page that came from this device's kept files may have no server to ask: it
 * then shows the saved copy, for the person it was saved for. `signedIn` is called when the server names that same person
 * after all. Everything else (another person, or a server that was down) loads the page again, so it starts from the
 * server's own answer. */
export async function readSessionOrCopy(signedIn: (session: SessionState) => void, reload: () => void = () => location.reload()): Promise<Opening> {
  const reading = readSessionState();
  if (!openedWithKeptFiles()) return { session: await reading };
  let timer: ReturnType<typeof setTimeout>;
  const first = await Promise.race([reading, new Promise<null>((done) => { timer = setTimeout(() => done(null), SESSION_WITHIN_MS); })]).finally(() => clearTimeout(timer));
  // Only a page of a signed-in person keeps files, so any other 200 comes from something in the server's place.
  if (first && first.kind !== "unreachable" && first.kind !== "loopback") return { session: first };
  const owner = await showCopyWithoutServer();
  if (!owner) return { session: await reading };
  const again = () => { stop(); reload(); };
  const ends = [onServerBack(again), onLiveData(again)], stop = () => { for (const end of ends) end(); };
  void reading.then((session) => {
    if (session.kind === "unreachable" || session.kind === "loopback") return noteServerDown();
    if (session.kind === "unauthenticated") return noteSessionEnded();
    if (serverDown() || !confirmSavedOwner(savedOwnerOf(session))) return again();
    stop();
    signedIn(session);
  });
  return { withoutServer: owner };
}
