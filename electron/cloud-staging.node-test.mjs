import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { CLOUD_ORIGIN, checkoutDestination, cloudOrigin, cloudTarget, createCloudAccountClient } from "./cloud-account.mjs";

test("SEIRA_CLOUD_STAGING is ignored: the app keeps Seira's own Cloud and its own token file", () => {
  const production = cloudTarget({});
  assert.deepEqual(production, { origin: CLOUD_ORIGIN, kind: "seira", staging: false, file: "cloud-account-seira.bin", saved: "cloud-accounts-seira.bin", places: "account-places-seira.json",
    environments: "environments-seira.json", sync: "cloud-sync-seira", look: "cloud-home-look-seira.json" });
  for (const value of ["1", "0", "true", "yes", " 1", "1 ", "01", "2", ""]) {
    assert.deepEqual(cloudTarget({ SEIRA_CLOUD_STAGING: value }), production, JSON.stringify(value));
  }
  assert.deepEqual(cloudTarget({ SEIRA_CLOUD_STAGING: "1", SEIRA_CLOUD_STAGING_URL: "https://evil.example.test" }), production, "only SEIRA_CLOUD_ORIGIN names an address");
  assert.equal(cloudTarget({ SEIRA_CLOUD_ORIGIN: "https://cloud.example.test", SEIRA_CLOUD_STAGING: "1" }).origin, "https://cloud.example.test");
});

test("the Cloud address is the one exact https origin, and only Dodo's live page is a checkout", () => {
  assert.equal(cloudOrigin(CLOUD_ORIGIN), CLOUD_ORIGIN);
  for (const value of ["http://cloud.seira.bot", `${CLOUD_ORIGIN}/`, `${CLOUD_ORIGIN}:8443`, "https://cloud.seira.bot.evil.test", "https://evil.fly.dev"]) {
    assert.throws(() => cloudOrigin(value), /Invalid Seira Cloud address/, value);
  }
  const test = "https://test.checkout.dodopayments.com/session/cks_1", live = "https://checkout.dodopayments.com/session/cks_1";
  assert.equal(checkoutDestination(test), null, "production never opens a test checkout");
  assert.equal(checkoutDestination(live), live);
  assert.equal(checkoutDestination(`${live}#x`), null);
});

test("a client started with SEIRA_CLOUD_STAGING talks only to Seira's Cloud and carries no staging marker", async () => {
  const requests = [];
  const answer = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetch = async url => {
    requests.push(url);
    return answer(404, { error: "not_found" });
  };
  const client = createCloudAccountClient({ origin: cloudTarget({ SEIRA_CLOUD_STAGING: "1" }).origin, fetch, deviceName: "Test VM", platform: "linux", appVersion: "0.1.113",
    store: { read: async () => null, write: async () => {} }, openBrowser: async () => {}, setTimer: () => 1, clearTimer: () => {} });
  try {
    assert.equal("staging" in (await client.start()), false);
    assert.equal((await client.emailStart("tester@example.test")).outcome === "sent", false);
    assert.ok(requests.every(url => url.startsWith(`${CLOUD_ORIGIN}/`)), "every request went to Seira's Cloud");
  } finally { client.close(); }
});

test("main keeps each Admin's sign-in, saved servers, Files state and Cloud name in their own files, and gives the client the chosen Admin", () => {
  const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  assert.match(main, /function environmentsFile\(\) \{\n  return path\.join\(app\.getPath\("userData"\), cloudTarget\(process\.env\)\.environments\);/);
  assert.match(main, /stateDir: cloudTarget\(process\.env\)\.sync,/);
  assert.match(main, /lookFile\(\(\) => path\.join\(app\.getPath\("userData"\), cloudTarget\(process\.env\)\.look\), fs\)/);
  for (const name of ['"environments.json"', '"cloud-home-look.json"']) assert.equal(main.includes(name), false, `no fixed ${name}`);
  const ensure = main.slice(main.indexOf("function ensureCloudAccount() {"), main.indexOf("\n}\n", main.indexOf("function ensureCloudAccount() {")));
  assert.match(ensure, /store: cloudAccountStore\(\),/);
  assert.match(main, /const cloudAccountStore = \(\) => \(activeSignIn \?\?= createCloudAccountStore\(\{ file: path\.join\(app\.getPath\("userData"\), cloudTarget\(process\.env\)\.file\)/);
  assert.match(main, /createCloudAccountStore\(\{ file: path\.join\(app\.getPath\("userData"\), cloudTarget\(process\.env\)\.saved\)/);
  assert.match(ensure, /origin: cloudTarget\(process\.env\)\.origin,/);
  assert.equal(main.includes('"cloud-account.bin"'), false, "no second, fixed token file");
});
