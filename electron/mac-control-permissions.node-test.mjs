import assert from "node:assert/strict";
import test from "node:test";
import { Writable } from "node:stream";

import { createServerLogger } from "./diagnostics.mjs";
import { macControlBundleLocation, macControlPermissions } from "./mac-control-permissions.mjs";

function fakes({ trusted = false, screen = "denied", requested = { accessibility: true, screenRecording: true } } = {}) {
  const calls = [];
  return {
    calls,
    sdk: { requestMacOSPermissions: () => { calls.push("request"); return requested; } },
    systemPreferences: {
      isTrustedAccessibilityClient: (prompt) => { calls.push(["trusted", prompt]); return trusted; },
      getMediaAccessStatus: (media) => { calls.push(["status", media]); return screen; },
    },
  };
}

test("a launch only reads the grants and never asks macOS, so no permission dialog opens", () => {
  const f = fakes();
  assert.deepEqual(macControlPermissions({ ask: false, sdk: f.sdk, systemPreferences: f.systemPreferences }), { accessibility: false, screenRecording: false });
  assert.deepEqual(f.calls, [["trusted", false], ["status", "screen"]]);
});

test("a launch with both grants already given reports them", () => {
  const f = fakes({ trusted: true, screen: "granted" });
  assert.deepEqual(macControlPermissions({ ask: false, sdk: f.sdk, systemPreferences: f.systemPreferences }), { accessibility: true, screenRecording: true });
  assert.ok(!f.calls.includes("request"));
});

test("startup diagnostics get the original status from the same permission reads", () => {
  const f = fakes({ trusted: true, screen: "not-determined" });
  const readings = [];
  const grants = macControlPermissions({
    ask: false,
    sdk: f.sdk,
    systemPreferences: f.systemPreferences,
    onRead: (reading) => readings.push(reading),
  });
  assert.deepEqual(grants, { accessibility: true, screenRecording: false });
  assert.deepEqual(readings, [{ accessibility: true, screenRecordingStatus: "not-determined" }]);
  assert.deepEqual(f.calls, [["trusted", false], ["status", "screen"]]);
});

test("a diagnostic failure preserves the startup grants without another read or prompt", () => {
  const f = fakes({ trusted: true, screen: "granted" });
  const grants = macControlPermissions({
    ask: false,
    sdk: f.sdk,
    systemPreferences: f.systemPreferences,
    onRead() { throw new Error("log unavailable"); },
  });
  assert.deepEqual(grants, { accessibility: true, screenRecording: true });
  assert.deepEqual(f.calls, [["trusted", false], ["status", "screen"]]);
});

test("when the person turns computer control on, macOS is asked", () => {
  const f = fakes({ requested: { accessibility: true, screenRecording: false } });
  const readings = [];
  assert.deepEqual(macControlPermissions({
    ask: true,
    sdk: f.sdk,
    systemPreferences: f.systemPreferences,
    onRead: (reading) => readings.push(reading),
  }), { accessibility: true, screenRecording: false });
  assert.deepEqual(f.calls, ["request"]);
  assert.deepEqual(readings, []);
});

test("startup diagnostics omit private paths and custom bundle names", () => {
  const home = "/fixture/private-account";
  assert.deepEqual(macControlBundleLocation("/Applications/Seira.app/Contents/MacOS/Seira", home), {
    bundleLocation: "system-applications", bundleName: "Seira.app",
  });
  assert.deepEqual(macControlBundleLocation(`${home}/Applications/Private Name.app/Contents/MacOS/Seira`, home), {
    bundleLocation: "user-applications", bundleName: "custom",
  });
  assert.deepEqual(macControlBundleLocation(`${home}/Downloads/Seira.app/Contents/MacOS/Seira`, home), {
    bundleLocation: "other", bundleName: "Seira.app",
  });
  assert.deepEqual(macControlBundleLocation("/private/var/folders/x/y/AppTranslocation/id/d/Seira.app/Contents/MacOS/Seira", home), {
    bundleLocation: "translocated", bundleName: "Seira.app",
  });
});

test("an asynchronous log failure preserves startup grants and the next write opens a new stream", async () => {
  const f = fakes({ trusted: true, screen: "granted" });
  const failed = new Writable({
    write(_chunk, _encoding, done) { setImmediate(() => done(new Error("disk full"))); },
  });
  const closed = new Promise((resolve) => failed.once("close", resolve));
  const lines = [];
  const next = new Writable({
    write(chunk, _encoding, done) { lines.push(chunk.toString()); done(); },
  });
  const sinks = [failed, next];
  const log = createServerLogger(() => sinks.shift());
  const grants = macControlPermissions({
    ask: false, sdk: f.sdk, systemPreferences: f.systemPreferences, onRead: () => log("startup"),
  });
  await closed;
  assert.deepEqual(grants, { accessibility: true, screenRecording: true });
  assert.deepEqual(f.calls, [["trusted", false], ["status", "screen"]]);
  log("ready");
  next.end();
  assert.equal(lines.length, 1);
  assert.match(lines[0], /\] ready\n$/);
});
