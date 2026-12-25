import { letGoOfAppFiles, openedWithKeptFiles } from "./app-files";
import { finishSignOut } from "./pending-sign-out";
import { savedCopyKey, savedOwnerOf, type SavedOwner } from "./saved-copy";
import { confirmSavedOwner, endSavedCopies, showCopyWithoutServer } from "./saved-copy-page";
import { noteServerDown, onLiveData, onServerBack, serverDown } from "./server-answer";
import { readSessionState, type SessionState } from "./session";
import { noteSessionEnded } from "./session-ended";

/** How long the server has to say who is signed in before this page shows its saved copy without that answer. */
export const SESSION_WITHIN_MS = 1_500;
/** The same, for a page that has no copy to show, and for one that loaded again because the server was there. */
export const SESSION_AT_LAST_MS = 30_000;
const ASK_FIRST = "seira.server-was-there";

/** Loads the page again for the server's own answer. That load waits for it: a server that is slow every time would
 * otherwise get the copy on screen and this reload again, without end. */
function loadForAnswer(reload: () => void): void {
  try { sessionStorage.setItem(ASK_FIRST, "1"); } catch { }
  reload();
}

function serverWasThere(): boolean {
  try {
    const was = sessionStorage.getItem(ASK_FIRST) !== null;
    sessionStorage.removeItem(ASK_FIRST);
    return was;
  } catch { return false; }
}

export type Opening = { session: SessionState; withoutServer?: undefined } | { session?: undefined; withoutServer: SavedOwner };

/** Who is signed in, as the server says it. A page that came from this device's kept files may have no server to ask: it
 * then shows the saved copy, for the person it was saved for. `signedIn` is called when the server names that same person
 * after all. Everything else (other rights, or a server that was down) loads the page again, so it starts from the
 * server's own answer; for another person, what this device kept goes first. */
export async function readSessionOrCopy(signedIn: (session: SessionState) => void, reload: () => void = () => location.reload()): Promise<Opening> {
  const reading = readSessionState().then(finishSignOut);
  if (!openedWithKeptFiles()) return { session: await reading };
  const within = (ms: number) => {
    let timer: ReturnType<typeof setTimeout>;
    return Promise.race([reading, new Promise<null>((done) => { timer = setTimeout(() => done(null), ms); })]).finally(() => clearTimeout(timer));
  };
  const first = await within(serverWasThere() ? SESSION_AT_LAST_MS : SESSION_WITHIN_MS);
  // Only a page of a signed-in person keeps files, so any other 200 comes from something in the server's place.
  if (first && first.kind !== "unreachable" && first.kind !== "loopback") return { session: first };
  const owner = await showCopyWithoutServer();
  if (!owner) {
    const last = first ?? await within(SESSION_AT_LAST_MS);
    if (last && last.kind !== "unreachable") return { session: last };
    // Nothing to show without the server: the next load fails, and the app asks what to do, as for any server that is down.
    await letGoOfAppFiles();
    reload();
    return { session: last ?? { kind: "unreachable", error: "" } };
  }
  const again = () => { stop(); loadForAnswer(reload); };
  const ends = [onServerBack(again), onLiveData(again)], stop = () => { for (const end of ends) end(); };
  void reading.then((session) => {
    if (session.kind === "unreachable" || session.kind === "loopback") return noteServerDown();
    if (session.kind === "unauthenticated") return noteSessionEnded();
    const named = savedOwnerOf(session);
    if (!named || savedCopyKey(named) !== savedCopyKey(owner)) { stop(); return void endSavedCopies().then(() => loadForAnswer(reload)); }
    if (serverDown() || !confirmSavedOwner(named)) return again();
    stop();
    signedIn(session);
  });
  return { withoutServer: owner };
}
