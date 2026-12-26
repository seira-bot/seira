// A real server with a tunnel address, a tailnet address and an own domain gives a phone every route in its link, and
// a paired phone can ask for the routes again. A stranger who came through a proxy learns nothing.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { launchVerificationServer, type VerificationServer } from "../scripts/control-seira.ts";
import { openSse } from "./testing/sse.ts";

const TUNNEL = `https://c-${"a".repeat(32)}.seira.run`;
const TAILNET = "https://box.tail1234.ts.net";
let fixture: VerificationServer;
let url: string;

const call = async (path: string, init: RequestInit = {}) => {
  const response = await fetch(url + path, { ...init, headers: { "content-type": "application/json", origin: url, ...init.headers }, signal: AbortSignal.timeout(30_000) });
  return { status: response.status, text: await response.text() };
};
const endpointsOf = (link: string) => JSON.parse(Buffer.from(/[#&]endpoints=([^&]+)/.exec(link)![1]!, "base64url").toString("utf8")) as Array<{ url: string; kind: string; priority: number }>;

beforeAll(async () => {
  fixture = await launchVerificationServer({ SEIRA_PUBLIC_URL: TUNNEL, SEIRA_PHONE_ROUTES: TAILNET });
  url = fixture.info.url;
}, 60_000);
afterAll(async () => { await fixture?.close(); });

describe("phone routes", () => {
  it("puts every route in the code link and the token link, with the tunnel first to open", async () => {
    const minted = await call("/api/auth/pairing", { method: "POST", body: JSON.stringify({ scopes: ["client"] }) });
    expect(minted.status).toBe(200);
    const body = JSON.parse(minted.text) as { code: string; url: string; inviteUrl: string };
    expect(body.url.startsWith(`${TUNNEL}/pair#code=${body.code}&endpoints=`)).toBe(true);
    const expected = [{ url: TAILNET, kind: "hosted", priority: 0 }, { url: TUNNEL, kind: "hosted", priority: 1 }];
    expect(endpointsOf(body.url)).toEqual(expected);
    const invite = new URL(body.inviteUrl);
    expect(invite.searchParams.get("address")).toBe(TUNNEL);
    expect(JSON.parse(Buffer.from(invite.searchParams.get("endpoints")!, "base64url").toString("utf8"))).toEqual(expected);
  }, 60_000);

  it("answers a paired phone with the routes and refuses a caller who has not paired", async () => {
    const minted = JSON.parse((await call("/api/auth/pairing", { method: "POST", body: JSON.stringify({ scopes: ["client"] }) })).text) as { code: string };
    const paired = JSON.parse((await call("/api/auth/pair", { method: "POST", body: JSON.stringify({ code: minted.code }) })).text) as { token: string };
    const answer = await call("/api/companion/endpoints", { headers: { authorization: `Bearer ${paired.token}` } });
    expect(answer.status).toBe(200);
    const snapshot = JSON.parse(answer.text) as { serverName: string; endpoints: unknown[]; version: string };
    expect(snapshot.endpoints).toEqual([{ url: TAILNET, kind: "hosted", priority: 0 }, { url: TUNNEL, kind: "hosted", priority: 1 }]);
    expect(snapshot.serverName).toBeTruthy();
    expect(snapshot.version).toBeTruthy();

    const stranger = await call("/api/companion/endpoints", { headers: { "x-forwarded-for": "203.0.113.9" } });
    expect(stranger.status).toBe(403);
    expect(stranger.text).not.toContain(snapshot.serverName);
    expect(stranger.text).not.toContain(snapshot.version);
    expect(stranger.text).not.toContain(TAILNET);
  }, 60_000);

  it("gives a phone paired here the list of phones, and without the admin scope only itself", async () => {
    const pair = async (scopes: string[], label: string) => {
      const { code } = JSON.parse((await call("/api/auth/pairing", { method: "POST", body: JSON.stringify({ scopes, device: "phone" }) })).text) as { code: string };
      const paired = await call("/api/auth/pair", { method: "POST", body: JSON.stringify({ code, label }) });
      return { authorization: `Bearer ${(JSON.parse(paired.text) as { token: string }).token}` };
    };
    const admin = await pair(["admin", "client"], "List owner phone");
    const client = await pair(["client"], "List guest phone");
    const read = async (headers: Record<string, string>) => {
      const answer = await call("/api/companion/devices", { headers });
      expect(answer.status, answer.text).toBe(200);
      return JSON.parse(answer.text) as { devices: Array<{ name: string; you: boolean }> };
    };
    expect((await read(admin)).devices).toEqual(expect.arrayContaining([expect.objectContaining({ name: "List owner phone", you: true }), expect.objectContaining({ name: "List guest phone", you: false })]));
    expect(await read(client)).toEqual({ devices: [{ name: "List guest phone", pairedAt: expect.any(Number), lastSeenAt: expect.any(Number), you: true }] });
    expect((await call("/api/companion/devices")).status).toBe(404);
    expect((await call("/api/companion/devices", { headers: { "x-forwarded-for": "203.0.113.9" } })).status).toBe(403);
  }, 60_000);

  it("gives an admin's phone who can sign in, and refuses a phone without the admin scope", async () => {
    // A server of its own: a sign-in list makes a server shared, which changes what other tests here read.
    const listed = await launchVerificationServer({ SEIRA_PUBLIC_URL: TUNNEL });
    try {
      const ask = async (path: string, init: RequestInit = {}) => {
        const response = await fetch(listed.info.url + path, { ...init, headers: { "content-type": "application/json", origin: listed.info.url, ...init.headers }, signal: AbortSignal.timeout(30_000) });
        return { status: response.status, text: await response.text() };
      };
      const pair = async (scopes: string[]) => {
        const { code } = JSON.parse((await ask("/api/auth/pairing", { method: "POST", body: JSON.stringify({ scopes, device: "phone" }) })).text) as { code: string };
        const paired = await ask("/api/auth/pair", { method: "POST", body: JSON.stringify({ code, label: "People phone" }) });
        return { authorization: `Bearer ${(JSON.parse(paired.text) as { token: string }).token}` };
      };
      const saved = await ask("/api/config", { method: "PUT", body: JSON.stringify({ signIn: { admins: ["boss@corp.test"], members: ["@corp.test"] } }) });
      expect(saved.status, saved.text).toBe(200);
      const answer = await ask("/api/people/summary", { headers: await pair(["admin", "client"]) });
      expect(answer.status, answer.text).toBe(200);
      expect(JSON.parse(answer.text)).toEqual({
        state: "listed",
        people: [
          { entry: "boss@corp.test", role: "admin", lastSeenAt: null, devices: 0 },
          { entry: "@corp.test", role: "member", lastSeenAt: null, devices: 0 },
        ],
        places: { used: 1, limit: 5 },
      });
      const refused = await ask("/api/people/summary", { headers: await pair(["client"]) });
      expect(refused.status).toBe(403);
      expect(refused.text).not.toContain("corp.test");
    } finally {
      await listed.close();
    }
  }, 60_000);

  it("gives a verified desktop companion the single-person reader key", async () => {
    const owner = randomBytes(32).toString("base64url");
    const companion = randomBytes(32).toString("base64url");
    const realFetch = globalThis.fetch;
    const setupFetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => realFetch(input, {
      ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), "x-seira-desktop-owner": owner },
    }));
    let desktop: VerificationServer;
    try {
      desktop = await launchVerificationServer({ SEIRA_TEST_DESKTOP_OWNER_TOKEN: owner, SEIRA_TEST_DESKTOP_COMPANION_TOKEN: companion });
    } finally {
      setupFetch.mockRestore();
    }
    try {
      const answer = await fetch(desktop.info.url + "/api/config", {
        headers: { "x-seira-companion": "1", "x-seira-companion-device": "phone-test", "x-seira-companion-auth": companion },
        signal: AbortSignal.timeout(30_000),
      });
      expect(answer.status).toBe(200);
      expect((await answer.json() as { reader?: string }).reader).toBe("user");
      expect(answer.headers.get("cache-control")).toBe("no-store");
      const shared = await fetch(desktop.info.url + "/api/config", {
        method: "PATCH", headers: { "content-type": "application/json", origin: desktop.info.url, "x-seira-desktop-owner": owner },
        body: JSON.stringify({ signIn: { members: ["reader@example.test"] } }),
      });
      expect(shared.status).toBe(200);
      const ambiguous = await fetch(desktop.info.url + "/api/config", {
        headers: { "x-seira-companion": "1", "x-seira-companion-device": "phone-test", "x-seira-companion-auth": companion },
      });
      expect(ambiguous.status).toBe(200);
      expect(await ambiguous.json()).not.toHaveProperty("reader");
      // This computer is not shared, so its phone is told of nobody, whatever the sign-in list still holds.
      const people = await fetch(desktop.info.url + "/api/people/summary", {
        headers: { "x-seira-companion": "1", "x-seira-companion-device": "phone-test", "x-seira-companion-auth": companion },
      });
      expect(people.status).toBe(200);
      expect(await people.json()).toEqual({ state: "notShared", people: [] });
    } finally {
      await desktop.close();
    }
  }, 60_000);

  it("gives a paired phone the reader key, not an unbound local caller", async () => {
    const minted = JSON.parse((await call("/api/auth/pairing", { method: "POST", body: JSON.stringify({ scopes: ["admin", "client"] }) })).text) as { code: string };
    const paired = JSON.parse((await call("/api/auth/pair", { method: "POST", body: JSON.stringify({ code: minted.code }) })).text) as { token: string };
    const headers = { authorization: `Bearer ${paired.token}` };
    const config = await call("/api/config", { headers });
    expect(config.status).toBe(200);
    expect(JSON.parse(config.text).reader).toBe("user");
    const local = await call("/api/config");
    expect(local.status).toBe(200);
    expect(JSON.parse(local.text)).not.toHaveProperty("reader");
    const patch = await call("/api/config", { method: "PATCH", headers, body: JSON.stringify({ reader: "other" }) });
    expect(patch.status).toBeLessThan(500);
    expect(JSON.parse(patch.text)).not.toHaveProperty("reader");
    expect(JSON.parse((await call("/api/config", { headers })).text).reader).toBe("user");
  }, 60_000);

  it("lets a paired admin rename, pause and resume a department, and refuses a client-only phone", async () => {
    const pair = async (scopes: string[]) => {
      const opened = await call("/api/auth/pairing", { method: "POST", body: JSON.stringify({ scopes, device: "phone" }) });
      expect(opened.status).toBe(200);
      const paired = await call("/api/auth/pair", { method: "POST", body: JSON.stringify({ code: JSON.parse(opened.text).code }) });
      expect(paired.status).toBe(200);
      return { authorization: `Bearer ${JSON.parse(paired.text).token}` };
    };
    const client = await pair(["client"]);
    const admin = await pair(["admin", "client"]);
    const made = await call("/api/bots", { method: "POST", body: JSON.stringify({ name: "Scout" }) });
    expect(made.status).toBeLessThan(300);
    const { id } = JSON.parse(made.text).bot;
    const filed = await call("/api/sidebar-sections", { method: "POST", body: JSON.stringify({ name: "Phone sales", botIds: [id] }) });
    expect(filed.status).toBe(200);
    const path = "/api/sidebar-sections?section=Phone%20sales";
    const patch = { method: "PATCH", body: JSON.stringify({ name: "Phone revenue" }) };
    expect((await call(path, { ...patch, headers: client })).status).toBe(403);
    const desktop = await openSse(url + "/api/events", { origin: url });
    try {
      const renamed = await call(path, { ...patch, headers: admin });
      expect(renamed.status, renamed.text).toBe(200);
      const update = await desktop.until((frame) => frame.kind === "sections" && frame.sections.includes("Phone revenue"), 10_000);
      expect(update.sections).not.toContain("Phone sales");
      const listed = JSON.parse((await call("/api/bots?messages=0")).text);
      expect(listed.bots).toContainEqual(expect.objectContaining({ id, section: "Phone revenue" }));

      const pausing = "/api/sidebar-sections/paused";
      const pause = (paused: boolean, headers: Record<string, string>) => call(pausing, { method: "POST", headers, body: JSON.stringify({ name: "Phone revenue", paused }) });
      expect((await pause(true, client)).status).toBe(403);
      expect((await call(pausing, { headers: client })).status).toBe(403);
      const paused = await pause(true, admin);
      expect(paused.status, paused.text).toBe(200);
      expect(JSON.parse(paused.text)).toEqual({ departments: ["Phone revenue"], bots: [], heldBots: [id], all: false, stopped: 0, mayStillRun: 0 });
      await desktop.until((frame) => frame.kind === "config" && frame.heldBots?.includes(id), 10_000);
      expect(JSON.parse((await call(pausing, { headers: admin })).text)).toEqual({ departments: ["Phone revenue"], bots: [], heldBots: [id], all: false });
      expect(JSON.parse((await call("/api/paused")).text)).toMatchObject({ departments: ["Phone revenue"] });
      expect((await call("/api/bots/" + id, { method: "PATCH", body: JSON.stringify({ hidden: true }) })).status).toBe(200);
      expect((await pause(false, admin)).status).toBe(404);
      expect(JSON.parse((await call(pausing, { headers: admin })).text)).toEqual({ departments: [], bots: [], heldBots: [], all: false });
      expect((await call("/api/bots/" + id, { method: "PATCH", body: JSON.stringify({ hidden: false }) })).status).toBe(200);
      expect(JSON.parse((await pause(false, admin)).text)).toMatchObject({ departments: [], heldBots: [] });
    } finally {
      desktop.close();
    }
  }, 60_000);

  it("shows an unpaired caller from a proxy no bot, account or route data", async () => {
    for (const headers of [{ "x-forwarded-for": "203.0.113.9" }, { "cf-connecting-ip": "203.0.113.9" }]) {
      for (const path of ["/api/bots", "/api/config", "/api/auth/session", "/api/auth/pairing", "/api/companion/endpoints"]) {
        const answer = await call(path, { headers });
        expect(answer.status, path).toBe(403);
        expect(answer.text, path).not.toMatch(/tail1234|seira\.run|"bots"|"serverName"|"version"/u);
      }
      const health = await call("/api/health", { headers });
      expect(["app", "legacyApp"]).toEqual(expect.arrayContaining(Object.keys(JSON.parse(health.text))));
    }
  }, 60_000);
});
