import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AdminActionRow } from "../admin-activity.ts";
import { json, onParsedBody, readBody } from "../harness/http.ts";
import { runHeadless } from "../headless/main.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import { releaseOf } from "../testing/whatsapp-build.ts";
import { createWhatsAppInstaller, type WhatsAppInstallerOptions } from "../whatsapp/install.ts";
import { NO_WHATSAPP_RELEASE } from "../whatsapp/release.ts";
import { dispatchRoutes } from "./table.ts";
import { createWhatsAppInstallRoutes } from "./whatsapp-install.ts";

const GOOD = "the pinned program";
const ADMIN: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const MEMBER = { kind: "session", via: "cookie", scopes: ["client"], session: { scopes: ["client"] } } as never as RequestAuth;

const cleanup: (() => Promise<void> | void)[] = [];
beforeEach(() => void vi.spyOn(console, "warn").mockImplementation(() => {}));
afterEach(async () => {
  vi.restoreAllMocks();
  for (const run of cleanup.splice(0).reverse()) await run();
});

const folder = () => {
  const dir = mkdtempSync(join(tmpdir(), "seira-wa-routes-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

async function setup({ enabled = true, auth = ADMIN, sessionLive = () => true, ...options }: Partial<WhatsAppInstallerOptions> & { enabled?: boolean; auth?: RequestAuth; sessionLive?: () => boolean } = {}) {
  const dataDir = folder();
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response(GOOD));
  const installer = createWhatsAppInstaller({ dataDir, target: "linux-x64", release: releaseOf(GOOD), storeEdition: false, fetchImpl, ...options });
  const rows: Omit<AdminActionRow, "at" | "actor">[] = [];
  const routes = [createWhatsAppInstallRoutes({ enabled: () => enabled, installer, record: (_auth, row) => void rows.push(row) })];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    onParsedBody(req, () => (sessionLive() ? null : { status: 401, error: "Your session ended." }));
    try {
      if (!(await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody }))) json(res, 404, { passed: true });
    } catch (error) {
      json(res, 500, { error: String(error) });
    }
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  cleanup.push(() => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path = "", body?: string, type = "application/json") => {
    const response = await fetch(`${base}/api/whatsapp/install${path}`, { method, ...(method === "GET" ? {} : { headers: { "content-type": type }, body: body ?? "{}" }) });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const upload = (body: string) => call("POST", "/file", body, "application/octet-stream");
  const program = join(dataDir, "tools", "whatsapp", "1.2.0", "seira-wa");
  return { base, call, upload, dataDir, fetchImpl, rows, program };
}

describe("WhatsApp install routes", () => {
  it("needs the admin scope in the shared rules and in the handler", async () => {
    for (const [method, path] of [["GET", ""], ["POST", ""], ["POST", "/file"], ["DELETE", ""]] as const) {
      expect(requiredScope(method, `/api/whatsapp/install${path}`)).toBe("admin");
      const { call, fetchImpl, program } = await setup({ auth: MEMBER });
      expect((await call(method, path, GOOD, path ? "application/octet-stream" : undefined)).status, `${method} ${path}`).toBe(403);
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(existsSync(program)).toBe(false);
    }
  });

  it("does not exist while the preview is off", async () => {
    const { call, upload, fetchImpl, program } = await setup({ enabled: false });
    for (const answer of [await call("GET"), await call("POST"), await upload(GOOD), await call("DELETE")]) expect(answer.status).toBe(404);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(existsSync(program)).toBe(false);
  });

  it("downloads after the answer and shows the state", async () => {
    let deliver: () => void = () => {};
    const fetchImpl = vi.fn<typeof fetch>(() => new Promise((resolve) => { deliver = () => resolve(new Response(GOOD)); }));
    const { call, rows } = await setup({ fetchImpl });
    expect(await call("GET")).toEqual({ status: 200, body: { phase: "idle", totalMb: 0 } });
    expect(await call("POST")).toEqual({ status: 202, body: { phase: "installing", step: "download", doneMb: 0, totalMb: 0 } });
    expect((await call("GET")).body).toMatchObject({ phase: "installing" });
    expect((await call("POST", "/file", GOOD, "application/octet-stream"))).toMatchObject({ status: 409, body: { code: "busy" } });
    await expect.poll(() => fetchImpl.mock.calls.length).toBe(1);
    expect((await call("POST")).status).toBe(202);
    deliver();
    await expect.poll(async () => (await call("GET")).body).toEqual({ phase: "installed" });
    expect(rows).toEqual([{ category: "engine", action: "whatsapp.install", target: { kind: "app", name: "WhatsApp" } }]);
  });

  it("refuses when there is nothing to install", async () => {
    const { call, upload, fetchImpl } = await setup({ release: NO_WHATSAPP_RELEASE });
    expect((await call("GET")).body).toEqual({ phase: "unavailable" });
    for (const answer of [await call("POST"), await upload(GOOD)]) {
      expect(answer).toEqual({ status: 409, body: { error: "WhatsApp can't be installed on this computer.", code: "unavailable" } });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("takes the pinned file and refuses any other, small or large", async () => {
    const { upload, rows, program } = await setup();
    for (const bad of ["something else", "x".repeat(3_000_000)]) {
      expect(await upload(bad)).toEqual({ status: 422, body: { error: "Couldn't install WhatsApp. Try again.", code: "check" } });
      expect(existsSync(program)).toBe(false);
    }
    expect(rows).toEqual([]);
    expect(await upload(GOOD)).toEqual({ status: 200, body: { phase: "installed" } });
    expect(readFileSync(program, "utf8")).toBe(GOOD);
  });

  it("installs nothing when the session ended while the file was sent", async () => {
    const { upload, rows, program } = await setup({ sessionLive: () => false });
    expect(await upload(GOOD)).toEqual({ status: 401, body: { error: "Your session ended.", code: "session_ended" } });
    expect(existsSync(program)).toBe(false);
    expect(rows).toEqual([]);
  });

  it("refuses content types that a form can send", async () => {
    const { call, fetchImpl, program } = await setup();
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data"]) {
      expect((await call("POST", "", "{}", type)).status).toBe(415);
      expect((await call("POST", "/file", GOOD, type)).status).toBe(415);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(existsSync(program)).toBe(false);
  });

  it("uninstalls and keeps messages.db", async () => {
    const { call, upload, dataDir, rows, program } = await setup();
    await upload(GOOD);
    writeFileSync(join(dataDir, "messages.db"), "messages");
    expect(await call("DELETE")).toEqual({ status: 200, body: { phase: "idle", totalMb: 0 } });
    expect(existsSync(program)).toBe(false);
    expect(readFileSync(join(dataDir, "messages.db"), "utf8")).toBe("messages");
    expect(rows.map((row) => row.action)).toEqual(["whatsapp.install", "whatsapp.uninstall"]);
  });

  it("answers only its own paths", async () => {
    const { base, call } = await setup();
    expect(await (await fetch(`${base}/api/whatsapp/other`)).json()).toEqual({ passed: true });
    expect((await call("PUT")).status).toBe(405);
  });
});

describe("seira whatsapp install", () => {
  const run = async (base: string, file: string) => {
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (text: string) => void out.push(text), err: (text: string) => void err.push(text), readStdin: async () => "" };
    const code = await runHeadless(["whatsapp", "install", file], { io, env: { SEIRA_URL: base } });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };

  it("sends a good file, and says plainly that a bad one was refused", async () => {
    const { base, program } = await setup();
    const dir = folder();
    const bad = join(dir, "bad");
    writeFileSync(bad, "something else");
    const refused = await run(base, bad);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("Couldn't install WhatsApp. Try again.");
    expect(existsSync(program)).toBe(false);
    const good = join(dir, "good");
    writeFileSync(good, GOOD);
    expect(await run(base, good)).toMatchObject({ code: 0, out: "WhatsApp is installed." });
    expect(readFileSync(program, "utf8")).toBe(GOOD);
  });

  it("says when the server does not have WhatsApp", async () => {
    const { base } = await setup({ enabled: false });
    const file = join(folder(), "file");
    writeFileSync(file, GOOD);
    expect(await run(base, file)).toMatchObject({ code: 1, err: expect.stringContaining("WhatsApp is not available on this server") });
  });
});
