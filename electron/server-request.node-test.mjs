import assert from "node:assert/strict";
import { test } from "node:test";
import { createServerRequest } from "./server-request.mjs";

function setup({ ready = true } = {}) {
  const calls = [];
  const state = { ready, port: 8799 };
  const request = createServerRequest({
    ready: () => state.ready,
    port: () => state.port,
    headers: () => ({ "X-Seira-Desktop-Owner": "owner-value" }),
    fetch: async (url, init) => { calls.push({ url, init }); return new Response("{}"); },
  });
  return { calls, state, request };
}

test("refuses to send while the service is not ready", async () => {
  const { calls, request } = setup({ ready: false });
  await assert.rejects(request("/api/config"));
  assert.equal(calls.length, 0);
});

test("refuses a path that is not one slash and a route", async () => {
  const { calls, request } = setup();
  for (const path of ["api/config", "//evil.example/x", "http://evil.example/x", "", undefined]) {
    await assert.rejects(request(path), String(path));
  }
  assert.equal(calls.length, 0);
});

test("sends to the loopback port with the owner header", async () => {
  const { calls, state, request } = setup();
  state.port = 18900;
  await request("/api/config?secretStorage=external", { method: "PUT", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(calls[0].url, "http://127.0.0.1:18900/api/config?secretStorage=external");
  assert.equal(calls[0].init.method, "PUT");
  assert.equal(calls[0].init.headers["X-Seira-Desktop-Owner"], "owner-value");
  assert.equal(calls[0].init.headers["content-type"], "application/json");
  assert.equal(calls[0].init.credentials, "omit");
});

test("does not let the caller allow a redirect or replace the owner header", async () => {
  const { calls, request } = setup();
  await request("/api/config", { redirect: "follow", headers: { "X-Seira-Desktop-Owner": "other" } });
  assert.equal(calls[0].init.redirect, "error");
  assert.equal(calls[0].init.headers["X-Seira-Desktop-Owner"], "owner-value");
});

test("reads readiness on each call", async () => {
  const { calls, state, request } = setup();
  await request("/a");
  state.ready = false;
  await assert.rejects(request("/b"));
  assert.equal(calls.length, 1);
});
