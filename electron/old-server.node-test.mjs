import assert from "node:assert/strict";
import test from "node:test";

import { descriptorRefusal, healthProblem, isOldServerRefusal, UPDATE_SERVER } from "./old-server.mjs";
import { PHONE_WIRE_NAMES } from "./phone-wire-names.mjs";

// What Seira v0.1.181 answers at the current environment path, by who asks.
const REFUSALS = [
  [404, "no route: GET /.well-known/seira/environment"],
  [403, "forbidden: loopback host required (pair this device to use the server remotely)"],
  [403, "forbidden: this request came through a proxy (pair this device to use the server remotely)"],
  [401, "unauthorized: this session has expired or was revoked; pair this device again"],
  [401, "unauthorized: this browser is not signed in. Open the sign-in link that seira serve or seira pair prints on this computer, or pair it with a code from Settings → Phone & devices"],
  [403, "forbidden: on this shared server a local request without a session may only use the service routes; sign in to change settings, people or access"],
];

test("an older Seira server is known by its own refusals", () => {
  for (const [status, error] of REFUSALS) assert.equal(isOldServerRefusal(status, error), true, error);
});

test("no other answer reads as an older Seira server", () => {
  for (const [status, error] of [
    [404, "Not Found"], [404, undefined], [404, "no route: GET /other"], [401, "unauthorized"], [403, { toString: null }],
    [401, "pair this device from Remote access settings on the host computer"],
    [200, REFUSALS[0][1]], [502, REFUSALS[0][1]], [403, `forbidden: ${"x".repeat(400)} pair this device again`], [403, `forbidden: x; pair this device again${"x ".repeat(200)}`],
  ]) assert.equal(isOldServerRefusal(status, error), false, `${status} ${String(typeof error)}`);
});

test("only the Seira name in a health answer is a supported server, and the old name reads as too old", () => {
  assert.equal(healthProblem({ app: "seira", legacyApp: PHONE_WIRE_NAMES.healthApp.legacy }), null);
  assert.equal(healthProblem({ app: PHONE_WIRE_NAMES.healthApp.legacy }), "tooOld");
  for (const health of [null, undefined, {}, "seira", { app: ["seira"] }, { app: "Seira" }, { legacyApp: "seira" }, { legacyApp: PHONE_WIRE_NAMES.healthApp.legacy }]) assert.equal(healthProblem(health), "notSeira");
});

test("a refused descriptor asks a known session for the server's update, anyone else to connect, and keeps every other failure", () => {
  const refusal = (status) => Object.assign(new Error("refused"), { status });
  for (const status of [401, 403]) {
    assert.equal(descriptorRefusal({ kind: "session" }, refusal(status)).message, UPDATE_SERVER);
    assert.equal(descriptorRefusal({ kind: "loopback" }, refusal(status)).problem, "connect-first");
  }
  const missing = refusal(404), asleep = new Error("asleep");
  assert.equal(descriptorRefusal({ kind: "session" }, missing), missing);
  assert.equal(descriptorRefusal({ kind: "session" }, asleep), asleep);
});
