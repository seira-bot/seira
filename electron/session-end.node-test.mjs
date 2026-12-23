import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { SESSION_END_WAIT_MS, stopServerOnSessionEnd } from "./session-end.mjs";

function harness({ platform = "win32", pid = 42, diesAfter = 300 } = {}) {
  const app = new EventEmitter();
  const calls = [];
  let time = 0;
  let running = pid;
  stopServerOnSessionEnd({
    app, platform,
    quit: () => { calls.push("quit"); running = null; }, // the app forgets its server as soon as it quits
    serverPid: () => running,
    alive: (asked) => { assert.equal(asked, pid); assert.deepEqual(calls, ["quit"], "the server is asked to stop before the wait"); return time < diesAfter; },
    wait: (ms) => { time += ms; },
    now: () => time,
  });
  const open = () => { const win = new EventEmitter(); app.emit("browser-window-created", {}, win); return win; };
  return { open, calls, time: () => time };
}

test("a Windows session end stops the server and waits until it is gone", () => {
  const h = harness();
  h.open().emit("session-end");
  assert.deepEqual(h.calls, ["quit"]);
  assert.equal(h.time(), 300);
});

test("the wait ends before Windows counts the app as hung", () => {
  const h = harness({ diesAfter: Infinity });
  h.open().emit("session-end");
  assert.equal(h.time(), SESSION_END_WAIT_MS);
  assert.ok(SESSION_END_WAIT_MS < 5_000);
});

test("a second window does not stop the server or wait again", () => {
  const h = harness({ diesAfter: Infinity });
  const windows = [h.open(), h.open()];
  for (const win of windows) win.emit("session-end");
  assert.deepEqual(h.calls, ["quit"]);
  assert.equal(h.time(), SESSION_END_WAIT_MS);
});

test("with no server running the app only quits", () => {
  const h = harness({ pid: null });
  h.open().emit("session-end");
  assert.deepEqual(h.calls, ["quit"]);
  assert.equal(h.time(), 0);
});

test("other systems keep their own quit path", () => {
  const h = harness({ platform: "linux" });
  h.open().emit("session-end");
  assert.deepEqual(h.calls, []);
});

test("the main process quits through before-quit, which asks the server to stop", () => {
  const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  assert.match(main, /stopServerOnSessionEnd\(\{ app, quit: \(\) => app\.quit\(\), serverPid: \(\) => serverProc\?\.pid \?\? null, log: slog \}\)/);
});
