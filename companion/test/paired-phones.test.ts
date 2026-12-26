import { rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it } from "vitest";

import { DeviceRegistry } from "../src/devices.ts";
import { pairedPhoneList } from "../src/paired-phones.ts";
import { createProxyHandler } from "../src/proxy.ts";
import { DATA_DIR } from "../src/state.ts";

const closing: Array<() => Promise<void>> = [];
beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));
afterEach(async () => {
  for (const close of closing.splice(0)) await close();
});

const pair = (registry: DeviceRegistry, name: string) => {
  const result = registry.redeem(registry.openPairing().code, name);
  if ("error" in result) throw new Error(result.error);
  return result;
};

async function listening(server: ReturnType<typeof createServer>): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closing.push(() => new Promise((resolve) => server.close(() => resolve())));
  return (server.address() as AddressInfo).port;
}

async function setup(offered = true) {
  const registry = new DeviceRegistry();
  const reached: string[] = [];
  const harnessPort = await listening(createServer((req, res) => {
    reached.push(`${req.method} ${req.url}`);
    res.end("{}");
  }));
  const port = await listening(createServer(createProxyHandler({
    harnessPort,
    authenticate: (token) => registry.authenticate(token),
    redeem: () => ({ error: "not pairing", code: "pairing_not_open" }),
    serverName: () => "Test computer",
    ...(offered ? { pairedPhones: (id: string) => pairedPhoneList(registry.records(), id, { wifi: true, anywhere: false }) } : {}),
  })));
  const call = async (token: string | null, method = "GET", path = "/api/companion/devices") => {
    const reply = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: token ? { authorization: `Bearer ${token}` } : {} });
    return { status: reply.status, body: JSON.parse(await reply.text()) as Record<string, unknown>, cache: reply.headers.get("cache-control") };
  };
  return { registry, reached, call };
}

it("answers with exactly the allowed fields of each phone, and marks the one that asks", async () => {
  const { registry, reached, call } = await setup();
  const first = pair(registry, "Kitchen phone");
  const second = pair(registry, "Travel phone");
  registry.setBrowserControlAccess(second.device.id, true);
  registry.setRoutes(second.device.id, "local");
  const theirs = await call(second.token);
  expect((theirs.body.devices as Array<{ name: string; you: boolean }>).map((one) => [one.name, one.you])).toEqual([["Kitchen phone", false], ["Travel phone", true]]);
  registry.markE2E(second.device.id);

  const mine = await call(first.token);
  expect(mine.status).toBe(200);
  expect(mine.cache).toBe("private, no-store");
  const saved = Object.fromEntries(registry.records().map((record) => [record.name, record]));
  const entry = (name: string, you: boolean) => ({ name, pairedAt: saved[name].createdAt, lastSeenAt: saved[name].lastSeenAt, you });
  expect(mine.body).toStrictEqual({ devices: [entry("Kitchen phone", true), entry("Travel phone", false)], ways: { wifi: true, anywhere: false } });
  for (const record of registry.records()) {
    expect(JSON.stringify(mine.body)).not.toContain(record.id);
    expect(JSON.stringify(mine.body)).not.toContain(record.tokenHash);
  }

  expect(reached).toEqual([]);
});

it("keeps a field that a record or a caller gains out of the answer", () => {
  const record = { ...pair(new DeviceRegistry(), "Phone"), id: "d1", name: "Phone", tokenHash: "hash", createdAt: 1, lastSeenAt: 2, cloudDesktopAccess: true, browserControlAccess: true, otherWorkspaces: true, routes: "any" as const, address: "10.0.0.5" };
  const ways = { wifi: false, anywhere: true, url: "https://secret.example" };
  expect(pairedPhoneList([record], "d1", ways))
    .toStrictEqual({ devices: [{ name: "Phone", pairedAt: 1, lastSeenAt: 2, you: true }], ways: { wifi: false, anywhere: true } });
});

it("answers nobody without a live pairing, and changes nothing", async () => {
  const { registry, reached, call } = await setup();
  const phone = pair(registry, "Phone");
  expect((await call(null)).status).toBe(401);
  expect((await call("seira_wrong")).status).toBe(401);
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) expect((await call(phone.token, method)).status, method).toBe(403);
  expect((await call(phone.token, "DELETE", `/api/companion/devices/${phone.device.id}`)).status).toBe(403);
  expect(registry.count()).toBe(1);
  registry.revoke(phone.device.id);
  expect((await call(phone.token)).status).toBe(401);
  expect(reached).toEqual([]);
});

it("says there is no such list when the companion offers none", async () => {
  const { registry, reached, call } = await setup(false);
  expect(await call(pair(registry, "Phone").token)).toMatchObject({ status: 404, body: { error: "no route: GET /api/companion/devices" } });
  expect(reached).toEqual([]);
});
