import { appFilesAllowed, cameRightBack, letGoOfAppFiles, openedWithKeptFiles, tellSessionAnswer } from "./app-files";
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
/** How long until a server whose data came, but that did not say who is signed in, is asked again. */
export const ASK_AGAIN_MS = 30_000;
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
 * then shows the saved copy, for the person it was saved for. A page that the window left a moment ago does so without
 * waiting for the server. `signedIn` is called when the server names that same person after all. Everything else (other
 * rights, or a server that was down) loads the page again, so it starts from the server's own answer; for another person,
 * what this device kept goes first. */
export async function readSessionOrCopy(signedIn: (session: SessionState) => void, reload: () => void = () => location.reload()): Promise<Opening> {
  const reading = readSessionState().then(finishSignOut);
  void reading.then(({ kind }) => { if (kind !== "unreachable") void tellSessionAnswer(kind === "session"); });
  if (!openedWithKeptFiles()) return { session: await reading };
  const within = (ms: number) => {
    let timer: ReturnType<typeof setTimeout>;
    return Promise.race([reading, new Promise<null>((done) => { timer = setTimeout(() => done(null), ms); })]).finally(() => clearTimeout(timer));
  };
  /** Nothing opens here without the server. The next load is what any server that is down gives. */
  const onlyWithServer = async (last: SessionState | null, always = false): Promise<Opening> => {
    const answered = last !== null && last.kind !== "unreachable";
    if (always || !answered) await letGoOfAppFiles(always || (last?.kind === "unreachable" && last.answered === true));
    if (!answered) reload();
    return { session: last ?? { kind: "unreachable", error: "" } };
  };
  const [allowed, returning] = await Promise.all([appFilesAllowed(), cameRightBack()]);
  if (allowed === undefined) return { session: (await within(SESSION_AT_LAST_MS)) ?? { kind: "unreachable", error: "" } };
  if (!allowed) return onlyWithServer(await within(SESSION_AT_LAST_MS), true);
  const first = await within(serverWasThere() ? SESSION_AT_LAST_MS : returning ? 0 : SESSION_WITHIN_MS);
  // Only a page of a signed-in person keeps files, so any other 200 comes from something in the server's place.
  if (first && first.kind !== "unreachable" && first.kind !== "loopback") return { session: first };
  const owner = await showCopyWithoutServer();
  if (!owner) return onlyWithServer(first ?? await within(SESSION_AT_LAST_MS));

  let settled = false, asking = false, timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => { settled = true; clearTimeout(timer); for (const end of ends) end(); };
  const settle = (session: SessionState, inPlace: boolean): void => {
    if (session.kind === "unreachable" || session.kind === "loopback" || settled) return;
    stop();
    if (session.kind === "unauthenticated") return noteSessionEnded();
    const named = savedOwnerOf(session);
    if (named && savedCopyKey(named) !== savedCopyKey(owner)) return void endSavedCopies().then(() => loadForAnswer(reload));
    if (!inPlace || !confirmSavedOwner(named)) return loadForAnswer(reload);
    signedIn(session);
  };
  // The server's data can come while it still names nobody, or something else answers in its place. The page loads again
  // only once the session is there, or it would load again without end.
  const back = async () => {
    if (asking || settled) return;
    asking = true;
    settle(await readSessionState((url, init) => fetch(url, { ...init, cache: "no-store", signal: AbortSignal.timeout(SESSION_AT_LAST_MS) })).then(finishSignOut), false);
    asking = false;
    if (settled) return;
    clearTimeout(timer);
    timer = setTimeout(() => void back(), ASK_AGAIN_MS);
  };
  const ends = [onServerBack(() => void back()), onLiveData(() => void back())];
  void reading.then((session) => {
    if (session.kind === "unreachable" || session.kind === "loopback") return noteServerDown();
    settle(session, !serverDown());
  });
  return { withoutServer: owner };
}
