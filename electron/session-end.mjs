/** Windows gives a program 5 seconds to answer WM_ENDSESSION and can end it any time after the answer. The wait
 * stays below that, so Windows does not count the app as hung. */
export const SESSION_END_WAIT_MS = 4_000;
const POLL_MS = 50;

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

const block = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Windows sign-out, restart and shutdown: Electron emits no `before-quit` then, so without this the server is killed
 * with no graceful shutdown. `quit()` must send the server its shutdown message before it returns. The wait blocks on
 * purpose: once the `session-end` listener returns, Windows may end the app and the server with it.
 * `serverPid()`: the running server's process id, or null. */
export function stopServerOnSessionEnd({ app, quit, serverPid, log = () => {}, platform = process.platform, alive = processAlive, wait = block, now = Date.now }) {
  if (platform !== "win32") return;
  let ended = false;
  const sessionEnd = () => {
    if (ended) return; // every window hears it
    ended = true;
    const pid = serverPid();
    const start = now();
    quit();
    if (!pid) return;
    while (alive(pid)) {
      if (now() - start >= SESSION_END_WAIT_MS) return void log("session end: the server had not stopped in time");
      wait(POLL_MS);
    }
    log(`session end: the server stopped after ${now() - start} ms`);
  };
  app.on("browser-window-created", (_event, win) => win.on("session-end", sessionEnd));
}
