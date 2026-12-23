// A real server that serves its own Estates, in both modes: a bot publishes through the agents route, a visitor opens the
// link as the proxy in front would pass it on, and a page's own requests get nothing from the API with the signed-in
// person's cookie. No proxy or Tailscale runs here: the test sends the headers each of them adds.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { launchVerificationServer, verificationServerArgs, verificationServerEnvironment } from "../scripts/control-seira.ts";
import { SessionRegistry } from "./sessions.ts";
import { waitForExit } from "./testing/cleanup.ts";

const KEY = randomBytes(16).toString("hex");
const MODES = [["on the person's own domain", "https://seira.example.test", "203.0.113.9", "link"], ["on the tailnet", "https://box.tail1234.ts.net", "100.64.0.9", "tailnet"]] as const;

describe.each(MODES)("Estates served by the server itself, %s", (_name, origin, peer, access) => {
  it("publishes, opens sandboxed, keeps the session out of a page's reach and takes down without a trace", async () => {
    const fixture = await launchVerificationServer({ ...process.env, SEIRA_TEST_INTERNAL_CAPABILITY_KEY: KEY, SEIRA_OWN_ESTATES_URL: origin });
    const local = async (path: string, init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) => {
      const response = await fetch(`${fixture.info.url}${path}`, { method: init.method ?? "GET", headers: { "content-type": "application/json", ...init.headers }, ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) });
      return { status: response.status, body: await response.json() as any };
    };
    const outside = (path: string, headers: Record<string, string> = {}, method = "GET", body?: string) => new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
      const call = request(`${fixture.info.url}${path}`, { method, headers: { host: new URL(origin).host, "x-forwarded-for": peer, "x-forwarded-proto": "https", ...headers } }, (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { text += chunk; });
        res.on("end", () => { const { date: _date, ...rest } = res.headers; resolve({ status: res.statusCode!, headers: rest, body: text }); });
      });
      call.on("error", reject);
      call.end(body);
    });
    try {
      const bot = (await local("/api/bots", { method: "POST", body: { name: "Publisher" } })).body.bot;
      const site = join(fixture.info.dataDir, "workspaces", bot.id, "site");
      mkdirSync(site, { recursive: true });
      writeFileSync(join(site, "index.html"), "<!doctype html><h1>Bake sale</h1>");
      const { token } = (await local("/api/testing/internal-capability", { method: "POST", headers: { "x-seira-test-capability": KEY }, body: { botId: bot.id, threadId: bot.threadId } })).body;
      const tool = (name: string, body: unknown) => local(`/api/internal/pages/${name}`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body });
      const published = await tool("publish", { path: "site", title: "Bake sale" });
      expect(published).toMatchObject({ status: 200, body: { text: expect.stringContaining(`${origin}/e/`) } });
      const { apps } = (await local("/api/published-apps")).body;
      expect(apps).toMatchObject([{ source: "page", access, canDelete: true }]);
      const path = new URL(apps[0].url).pathname;
      expect(await outside(path)).toMatchObject({ status: 200, body: expect.stringContaining("Bake sale"), headers: { "content-security-policy": expect.stringMatching(/^sandbox allow-scripts allow-forms;/) } });

      const offer = (await local("/api/auth/pairing", { method: "POST", body: {} })).body as { code: string };
      const paired = await outside("/api/auth/pair", { "content-type": "application/json", origin }, "POST", JSON.stringify({ code: offer.code, label: "Laptop", cookie: true }));
      const cookie = String(paired.headers["set-cookie"]).split(";", 1)[0]!;
      expect((await outside("/api/bots", { cookie, "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty" })).status).toBe(200);
      // What a sandboxed page's fetch, image and form send, as if the browser had added the cookie to them.
      expect((await outside("/api/bots", { cookie, origin: "null", "sec-fetch-site": "cross-site", "sec-fetch-dest": "empty" })).status).toBe(403);
      expect((await outside("/api/bots", { cookie, "sec-fetch-site": "cross-site", "sec-fetch-dest": "image" })).status).toBe(403);
      expect((await outside("/api/bots", { cookie, origin: "null", "sec-fetch-site": "cross-site", "sec-fetch-dest": "document", "content-type": "text/plain" }, "POST", '{"name":"x"}')).status).toBe(403);
      // The Estate's own answer is the same with a session: it renews no cookie and says nothing about who asks.
      expect(await outside(path, { cookie })).toEqual(await outside(path));

      expect((await tool("unpublish", { path: "site" })).status).toBe(200);
      for (const rest of ["", "index.html"]) expect(await outside(`${path}${rest}`, { cookie })).toEqual(await outside(`/e/${"0".repeat(40)}/${rest}`));
      expect((await outside(path)).status).toBe(404);
      expect((await local("/api/published-apps")).body.apps).toEqual([]);
    } finally {
      await fixture.close();
    }
  }, 90_000);
});

it("on a server other people sign in to, keeps a member's turns, what they hand on and a live refresh away from an Estate", async () => {
  const parentEnv = { ...process.env, SEIRA_TEST_INTERNAL_CAPABILITY_KEY: KEY, SEIRA_OWN_ESTATES_URL: "https://seira.example.test", FAKE_CLAUDE_VERSION: "2.1.284", FAKE_CLAUDE_MODE: "hang" };
  const fixture = await launchVerificationServer(parentEnv);
  const { url, dataDir } = fixture.info;
  let server: ChildProcess = fixture.child;
  try {
    // The sign-in list and the sessions are read at start.
    await waitForExit(server, { signal: "SIGTERM" });
    const configPath = join(dataDir, "config.json"), signIn = { admins: ["admin@example.test"], members: ["member@example.test"] };
    writeFileSync(configPath, JSON.stringify({ ...JSON.parse(readFileSync(configPath, "utf8")), signIn }));
    const scopes = (email: string) => (email.startsWith("member") ? ["client" as const] : ["admin" as const, "client" as const]);
    const registry = new SessionRegistry({ file: join(dataDir, "sessions.json"), emailScopes: scopes });
    const [admin, member] = ["admin@example.test", "member@example.test"].map((email) => registry.issue({ label: email, email, scopes: scopes(email) }).token) as [string, string];
    registry.close();
    const env = verificationServerEnvironment(parentEnv, dataDir, Number(new URL(url).port));
    server = spawn(process.execPath, verificationServerArgs(env), { env, stdio: "ignore" });
    const api = async (path: string, token: string | null, body?: unknown, method = body === undefined ? "GET" : "POST", headers: Record<string, string> = {}) => {
      const response = await fetch(`${url}${path}`, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() as any };
    };
    await vi.waitFor(async () => expect((await fetch(`${url}/api/health`)).ok).toBe(true), { timeout: 30_000, interval: 150 });

    const { bot } = (await api("/api/bots", admin, { name: "Publisher" })).body, helper = (await api("/api/bots", admin, { name: "Helper" })).body.bot;
    for (const each of [bot, helper]) {
      mkdirSync(join(dataDir, "workspaces", each.id, "site"), { recursive: true });
      writeFileSync(join(dataDir, "workspaces", each.id, "site", "index.html"), "<h1>Hi</h1>");
    }
    const open = async (token: string) => (await api(`/api/bots/${bot.id}/tasks`, token, { title: "Chat" })).body.task.threadId as string;
    const tools = async (threadId: string, botId = bot.id) => {
      const { token } = (await api("/api/testing/internal-capability", null, { botId, threadId }, "POST", { "x-seira-test-capability": KEY })).body;
      return (path: string, body: unknown) => api(`/api/internal/${path}`, token, body);
    };
    const publish = { path: "site", title: "Hi", live: true };

    const published = await (await tools(await open(admin)))("pages/publish", publish);
    expect(published).toMatchObject({ status: 200, body: { text: expect.stringContaining("It is not live") } });
    const [record] = JSON.parse(readFileSync(join(dataDir, "published-pages.json"), "utf8")).pages as [{ pageId: string }];
    expect(record).not.toHaveProperty("live");

    // A turn the member started, still running.
    const theirs = await open(member);
    expect((await api(`/api/bots/${bot.id}/messages`, member, { text: "Publish the site", threadId: theirs })).status).toBeLessThan(300);
    await vi.waitFor(() => expect(readFileSync(join(dataDir, "fake-claude-dump.json"), "utf8")).toContain("Publish the site"), { timeout: 30_000, interval: 100 });
    const turn = await tools(theirs);
    expect((await turn("pages/publish", publish)).status).toBe(403);
    expect((await turn("pages/unpublish", { page_id: record.pageId })).status).toBe(403);
    expect((await api(`/api/published-pages/${record.pageId}/unpublish`, member, {})).status).toBe(403);
    expect((await api("/api/published-apps/delete", member, { id: `page-${record.pageId}` })).status).not.toBe(200);

    // What it hands to another bot is the member's work there too.
    const handed = await turn("coordinate-bots", { botIds: [helper.id], message: "Publish your site", reply: "none" });
    expect(handed.status, JSON.stringify(handed.body)).toBeLessThan(300);
    const thread = handed.body.receipts[0].threadId as string;
    expect(thread, JSON.stringify(handed.body)).toEqual(expect.any(String));
    expect((await (await tools(thread, helper.id))("pages/publish", publish)).status).toBe(403);

    // Trusted while the turn runs: their next conversation may publish, this turn still may not.
    expect((await api("/api/config", admin, { signIn: { ...signIn, trusted: signIn.members } }, "PUT")).status).toBe(200);
    for (const call of [["publish", publish], ["unpublish", { page_id: record.pageId }]] as const) {
      expect(await turn(`pages/${call[0]}`, call[1])).toMatchObject({ status: 403, body: { error: expect.stringContaining("only an admin, or a user an admin trusts") } });
    }
    expect((await (await tools(await open(member)))("pages/unpublish", { page_id: record.pageId })).status).toBe(200);
  } finally {
    await waitForExit(server, { signal: "SIGTERM" });
    await fixture.close();
  }
}, 120_000);
