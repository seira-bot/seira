// A real server that serves its own Estates, in both modes: a bot publishes through the agents route, a visitor opens the
// link as the proxy in front would pass it on, and a page's own requests get nothing from the API with the signed-in
// person's cookie. No proxy or Tailscale runs here: the test sends the headers each of them adds.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import { launchVerificationServer } from "../scripts/control-seira.ts";
import { SessionRegistry } from "./sessions.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { childEnv } from "./testing/seira-env.ts";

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

it("publishes and takes down for an admin's conversation only, when other people sign in to the server", async () => {
  const home = mkdtempSync(join(tmpdir(), "seira-own-estates-e2e-")), data = join(home, ".seira");
  mkdirSync(data);
  writeFileSync(join(data, "config.json"), JSON.stringify({ signIn: { admins: ["admin@example.test"], members: ["member@example.test"] } }));
  const registry = new SessionRegistry({ file: join(data, "sessions.json"), emailScopes: (email) => (email.startsWith("member") ? ["client"] : ["admin", "client"]) });
  const tokens = Object.fromEntries((["admin", "member"] as const).map((who) => [who, registry.issue({ label: who, email: `${who}@example.test`, scopes: who === "member" ? ["client"] : ["admin", "client"] }).token])) as Record<"admin" | "member", string>;
  registry.close();
  const port = await freePortBlock([0, 1]);
  const child = spawn(process.execPath, [fileURLToPath(new URL("./index.ts", import.meta.url))], { stdio: "ignore",
    env: childEnv({ HOME: home, USERPROFILE: home, SEIRA_PORT: String(port), SEIRA_WEBHOOK_PORT: String(port + 1), SEIRA_TEST_INTERNAL_CAPABILITY_KEY: KEY, SEIRA_OWN_ESTATES_URL: "https://seira.example.test" }) });
  const api = async (path: string, token: string | null, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as any };
  };
  try {
    await vi.waitFor(async () => expect((await fetch(`http://127.0.0.1:${port}/api/health`)).ok).toBe(true), { timeout: 30_000, interval: 150 });
    const { bot } = (await api("/api/bots", tokens.admin, { name: "Publisher" })).body;
    const site = join(data, "workspaces", bot.id, "site");
    mkdirSync(site, { recursive: true });
    writeFileSync(join(site, "index.html"), "<h1>Hi</h1>");
    const from = async (who: "admin" | "member") => {
      const opened = await api(`/api/bots/${bot.id}/tasks`, tokens[who], { title: who });
      const threadId = opened.body.task?.threadId ?? opened.body.threadId;
      const { token } = (await api("/api/testing/internal-capability", null, { botId: bot.id, threadId }, { "x-seira-test-capability": KEY })).body;
      return (name: string, body: unknown) => api(`/api/internal/pages/${name}`, token, body);
    };
    const member = await from("member"), admin = await from("admin");
    expect((await member("publish", { path: "site", title: "Hi" })).status).toBe(403);
    expect(await admin("publish", { path: "site", title: "Hi" })).toMatchObject({ status: 200 });
    const id = (JSON.parse(readFileSync(join(data, "published-pages.json"), "utf8")) as { pages: Array<{ pageId: string }> }).pages[0]!.pageId;
    expect((await member("unpublish", { page_id: id })).status).toBe(403);
    expect((await api(`/api/published-pages/${id}/unpublish`, tokens.member, {})).status).toBe(403);
    expect((await admin("unpublish", { page_id: id })).status).toBe(200);
  } finally {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  }
}, 90_000);
