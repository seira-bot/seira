import assert from "node:assert/strict";
import { test } from "node:test";
import { createLaunchReadiness, createServiceReadiness } from "./service-readiness.mjs";
import { createServerRequest } from "./server-request.mjs";
import { installServerSessions } from "./server-session.mjs";
import authModule from "./desktop-server-auth.cjs";

const { desktopServerHeaders } = authModule;
const TOKEN = "t".repeat(43);

function wire(mode) {
  const launch = createLaunchReadiness();
  if (mode) launch.use(mode);
  const calls = [];
  const request = createServerRequest({
    ready: launch.isReady,
    port: launch.port,
    headers: () => desktopServerHeaders({}, { packaged: launch.ownerCapable(), token: TOKEN }),
    fetch: async (url, init) => { calls.push({ url, init }); return new Response("{}"); },
  });
  let hook = null;
  installServerSessions({
    app: { on() {} },
    defaultSession: { webRequest: { onBeforeSendHeaders: (fn) => { hook = fn; } } },
    serverPort: () => launch.port(),
    ownerToken: () => (launch.ownerCapable() ? TOKEN : null),
  });
  const sessionHeaders = (port) => {
    let out;
    hook({ url: `http://127.0.0.1:${port}/api/x`, requestHeaders: {} }, (result) => { out = result.requestHeaders; });
    return out;
  };
  return { launch, calls, request, sessionHeaders };
}

test("a service is not ready before it reports its own start", () => {
  const service = createServiceReadiness();
  assert.equal(service.current().ready, false);
  service.starting();
  assert.deepEqual(service.current(), { phase: "starting", ready: false, port: null });
});

test("startup to ready, to failure, to a new start and to shutdown", () => {
  const service = createServiceReadiness();
  service.starting();
  assert.equal(service.ready(8801), true);
  assert.deepEqual(service.current(), { phase: "ready", ready: true, port: 8801 });
  service.failed();
  assert.deepEqual(service.current(), { phase: "failed", ready: false, port: null });
  service.starting();
  assert.equal(service.current().ready, false);
  service.ready(8802);
  assert.equal(service.current().port, 8802);
  service.stopped();
  assert.deepEqual(service.current(), { phase: "stopped", ready: false, port: null });
  assert.equal(service.ready(8802), false);
  service.starting();
  service.failed();
  assert.equal(service.current().phase, "stopped");
});

test("a port that is not a listening port never makes a service ready", () => {
  const service = createServiceReadiness();
  for (const port of [undefined, null, 0, 70_000, "8799", 1.5]) {
    assert.equal(service.ready(port), false);
  }
  assert.equal(service.current().ready, false);
});

test("before a launch mode is chosen nothing is ready and no header goes out", async () => {
  const { launch, calls, request, sessionHeaders } = wire(null);
  assert.equal(launch.ready(8799), false);
  await assert.rejects(request("/api/config"));
  assert.equal(calls.length, 0);
  assert.equal(sessionHeaders(8799)["X-Seira-Desktop-Owner"], undefined);
});

for (const mode of ["packaged", "remote"]) {
  test(`${mode}: both paths send the header only while the service is ready`, async () => {
    const { launch, calls, request, sessionHeaders } = wire(mode);

    launch.starting();
    await assert.rejects(request("/api/config"));
    assert.equal(sessionHeaders(8799)["X-Seira-Desktop-Owner"], undefined);

    launch.ready(8801);
    await request("/api/config");
    assert.equal(calls[0].url, "http://127.0.0.1:8801/api/config");
    assert.equal(calls[0].init.headers["X-Seira-Desktop-Owner"], TOKEN);
    assert.equal(sessionHeaders(8801)["X-Seira-Desktop-Owner"], TOKEN);
    assert.equal(sessionHeaders(8799)["X-Seira-Desktop-Owner"], undefined);

    launch.failed();
    await assert.rejects(request("/api/config"));
    assert.equal(sessionHeaders(8801)["X-Seira-Desktop-Owner"], undefined);

    launch.starting();
    launch.ready(8802);
    await request("/api/config");
    assert.equal(calls[1].url, "http://127.0.0.1:8802/api/config");
    assert.equal(sessionHeaders(8801)["X-Seira-Desktop-Owner"], undefined);

    launch.stopped();
    await assert.rejects(request("/api/config"));
    assert.equal(sessionHeaders(8802)["X-Seira-Desktop-Owner"], undefined);
    assert.equal(calls.length, 2);
  });
}

test("remote client: a failed relay start leaves both paths closed", async () => {
  const { launch, calls, request, sessionHeaders } = wire("remote");
  launch.starting();
  launch.failed();
  await assert.rejects(request("/api/config"));
  assert.equal(sessionHeaders(8798)["X-Seira-Desktop-Owner"], undefined);
  assert.equal(calls.length, 0);
});

test("development: requests go out without the owner header", async () => {
  const { launch, calls, request, sessionHeaders } = wire("development");
  assert.equal(launch.ownerCapable(), false);
  await assert.rejects(request("/api/config"));
  launch.ready(8799);
  await request("/api/config");
  assert.equal(calls[0].init.headers["X-Seira-Desktop-Owner"], undefined);
  assert.equal(sessionHeaders(8799)["X-Seira-Desktop-Owner"], undefined);
});

test("a mode never reads the readiness of another mode", () => {
  const launch = createLaunchReadiness();
  launch.use("development");
  launch.ready(8799);
  launch.use("remote");
  assert.equal(launch.isReady(), false);
  assert.equal(launch.port(), null);
  assert.equal(launch.ownerCapable(), false);
  launch.ready(8798);
  launch.use("packaged");
  assert.equal(launch.isReady(), false);
  assert.equal(launch.ownerCapable(), false);
  launch.use("remote");
  assert.equal(launch.port(), 8798);
});

test("shutdown closes every mode and an unknown mode is refused", () => {
  const launch = createLaunchReadiness();
  launch.use("packaged");
  launch.ready(8799);
  launch.stopped();
  assert.equal(launch.isReady(), false);
  assert.equal(launch.ready(8799), false);
  assert.throws(() => launch.use("other"));
});

test("the change callback follows every transition of the chosen mode", () => {
  const seen = [];
  const launch = createLaunchReadiness({ onChange: (ready) => seen.push(ready) });
  launch.use("packaged");
  launch.starting();
  launch.ready(8801);
  launch.failed();
  launch.starting();
  launch.ready(8802);
  launch.stopped();
  assert.deepEqual(seen, [false, false, true, false, false, true, false]);
});
