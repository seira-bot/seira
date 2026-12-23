import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import { existsSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as atomic from "../atomic.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { ChatGptPlanAuthController } from "./chatgpt-plan-auth.ts";

vi.mock("../atomic.ts", { spy: true });
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  return { ...real, writeFileSync: vi.fn(real.writeFileSync) };
});

// Real loopback callback and signed synthetic OIDC/JWKS/token/model endpoints; no real account or token.
describe("official ChatGPT plan OAuth", () => {
  let home: string;
  let directory: string;
  let server: Server;
  let origin: string;
  let authorization: URL;
  let mode: string;
  let calls: Array<{ path: string; params: URLSearchParams; authorization?: string }>;
  let controllers: ChatGptPlanAuthController[];
  let key: CryptoKey;
  let wrongKey: CryptoKey;

  const create = (account = "account-one") => {
    const controller = new ChatGptPlanAuthController({ directory: join(home, "chatgpt-plan", account), testServerUrl: origin });
    controllers.push(controller);
    return controller;
  };
  const stored = () => JSON.parse(readFileSync(join(directory, "credentials.json"), "utf8"));
  const expire = (left = -1000) => {
    const record = stored(); record.tokens.expiresAt = Date.now() + left;
    writeFileSync(join(directory, "credentials.json"), JSON.stringify(record), { mode: 0o600 });
  };
  async function begin(controller: ChatGptPlanAuthController) {
    const flow = await controller.start();
    authorization = new URL(flow.authorizationUrl!);
    return flow;
  }
  async function callback(controller: ChatGptPlanAuthController, override: Record<string, string> = {}) {
    const flow = await begin(controller);
    const url = new URL(authorization.searchParams.get("redirect_uri")!);
    url.search = new URLSearchParams({ state: authorization.searchParams.get("state")!, code: "fixture-code", client_id: "oaiapp_fixture_account_1", ...override }).toString();
    await fetch(url);
    await expect.poll(async () => (await controller.get(flow.flowId!)).phase).not.toBe("waiting");
    return controller.get(flow.flowId!);
  }
  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), "seira-chatgpt-plan-"));
    directory = join(home, "chatgpt-plan", "account-one");
    calls = []; controllers = []; mode = "success";
    const keys = await generateKeyPair("RS256"); key = keys.privateKey;
    wrongKey = (await generateKeyPair("RS256")).privateKey;
    const jwk = await exportJWK(keys.publicKey);
    server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const params = new URLSearchParams(Buffer.concat(chunks).toString());
      calls.push({ path: request.url!, params, authorization: request.headers.authorization });
      response.setHeader("Content-Type", "application/json");
      if (request.url === "/.well-known/jwks.json") {
        if (mode === "refresh-jwks-unavailable") { response.statusCode = 503; response.end("{}"); return; }
        response.end(JSON.stringify({ keys: [{ ...jwk, kid: "fixture", alg: "RS256" }] })); return;
      }
      if (request.url === "/.well-known/openid-configuration") { response.end(JSON.stringify({ issuer: origin, revocation_endpoint: `${origin}/revoke` })); return; }
      if (request.url === "/revoke") { response.statusCode = mode === "revoke-fails" ? 503 : 200; response.end(); return; }
      if (request.url === "/v1/models") {
        response.end(JSON.stringify({ models: [{ slug: "gpt-6.1-sol", display_name: "GPT-6.1 Sol", visibility: "list" }, { slug: "hidden", display_name: "Hidden", visibility: "hide" }, { slug: "gpt-fixture", display_name: "Fixture", visibility: "list" }] })); return;
      }
      if (request.url !== "/api/accounts/oauth/token") { response.statusCode = 404; response.end("{}"); return; }
      if (mode === "used-code") { response.statusCode = 400; response.end(JSON.stringify({ error: "invalid_grant" })); return; }
      if (params.get("grant_type") === "refresh_token") {
        if (mode === "refresh-revoked" || mode === "refresh-server-error") {
          response.statusCode = mode === "refresh-revoked" ? 400 : 503;
          response.end(JSON.stringify({ error: mode === "refresh-revoked" ? "refresh_token_reused" : "temporary_error", error_description: "never-show-fixture-secret" })); return;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
        if (mode === "refresh-short") {
          const nth = renewals().length;
          response.end(JSON.stringify({ access_token: `fixture-access-${nth}`, refresh_token: `fixture-refresh-${nth}`, token_type: "Bearer", expires_in: 60 })); return;
        }
        const idToken = mode.startsWith("refresh-id-") || mode === "refresh-jwks-unavailable" ? await new SignJWT({ email: "fixture@example.invalid" })
          .setProtectedHeader({ alg: "RS256", kid: "fixture" })
          .setSubject(mode === "refresh-id-subject" ? "other-subject" : "fixture-subject")
          .setIssuer(origin).setAudience("oaiapp_fixture_account_1").setIssuedAt().setExpirationTime("1h")
          .sign(mode === "refresh-id-invalid" ? wrongKey : key) : undefined;
        response.end(JSON.stringify({ access_token: "fixture-access-rotated", refresh_token: "fixture-refresh-rotated", token_type: "Bearer", expires_in: 3600, ...(idToken ? { id_token: mode === "refresh-id-malformed" ? 42 : idToken } : {}) })); return;
      }
      if (mode === "slow-exchange") await new Promise((resolve) => setTimeout(resolve, 80));
      const now = Math.floor(Date.now() / 1000);
      const id = await new SignJWT({ nonce: mode === "nonce" ? "wrong-nonce" : authorization.searchParams.get("nonce"), email: "fixture@example.invalid" })
        .setProtectedHeader({ alg: "RS256", kid: "fixture" })
        .setSubject(mode === "subject" ? "other-subject" : "fixture-subject")
        .setIssuer(mode === "issuer" ? "https://untrusted.invalid" : origin)
        .setAudience(mode === "audience" ? "wrong-client" : "oaiapp_fixture_account_1")
        .setIssuedAt(mode === "future" ? now + 3600 : now)
        .setExpirationTime(mode === "expired" ? now - 300 : now + 3600)
        .sign(mode === "signature" ? wrongKey : key);
      response.end(JSON.stringify({ access_token: "fixture-access-private", ...(mode === "no-consent" ? {} : { refresh_token: "fixture-refresh-private" }), id_token: id, token_type: "Bearer", expires_in: 3600,
        scope: mode === "no-consent" ? "openid profile email" : "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Fixture listener unavailable.");
    origin = `http://127.0.0.1:${address.port}`;
  });
  afterEach(async () => {
    await Promise.all(controllers.map((controller) => controller.dispose()));
    await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
    removeTempDir(home);
  });

  it("exchanges issued client ID + PKCE, verifies identity, stores privately, and discovers exact account models", async () => {
    const controller = create();
    expect((await callback(controller)).phase).toBe("succeeded");
    expect(authorization.searchParams.get("client_id")).toBe("dynamic_agent_client");
    expect(authorization.searchParams.get("agent_name_hint")).toBe("Seira.bot");
    expect(authorization.searchParams.get("ext_agent_host_id")).toMatch(/^urn:uuid:/);
    const exchange = calls.find((call) => call.path.endsWith("/token"))!;
    expect(exchange.params.get("client_id")).toBe("oaiapp_fixture_account_1");
    expect(exchange.params.get("redirect_uri")).toBe(authorization.searchParams.get("redirect_uri"));
    expect(new URL(exchange.params.get("redirect_uri")!).hostname).toBe("127.0.0.1");
    expect(createHash("sha256").update(exchange.params.get("code_verifier")!).digest("base64url")).toBe(authorization.searchParams.get("code_challenge"));
    expect(await controller.accessToken()).toBe("fixture-access-private");
    expect(await controller.models()).toEqual({ default: "gpt-6.1-sol", options: [{ id: "gpt-6.1-sol", label: "GPT-6.1 Sol" }, { id: "gpt-fixture", label: "Fixture" }] });
    expect(calls.at(-1)?.authorization).toBe("Bearer fixture-access-private");
    expect(await controller.snapshot()).toMatchObject({ authenticated: true, account: { email: "fixture@example.invalid", method: "login" } });
    expect(JSON.stringify(await controller.snapshot())).not.toContain("fixture-access");
    if (process.platform !== "win32") {
      expect(statSync(join(directory, "credentials.json")).mode & 0o777).toBe(0o600);
      expect(statSync(directory).mode & 0o777).toBe(0o700);
      expect(statSync(join(home, "chatgpt-plan", "host-id.json")).mode & 0o777).toBe(0o600);
    }
  });
  it("hides a model ChatGPT refused for this account only, until it signs in again or signs out", async () => {
    const controller = create(); await callback(controller);
    await controller.refuseModel("gpt-6.1-sol");
    expect(controller.refusedModels()).toEqual(["gpt-6.1-sol"]);
    expect(await controller.models()).toEqual({ default: "gpt-fixture", options: [{ id: "gpt-fixture", label: "Fixture" }] });
    if (process.platform !== "win32") expect(statSync(join(directory, "refused-models.json")).mode & 0o777).toBe(0o600);
    const other = create("account-two"); await callback(other);
    expect((await other.models()).default).toBe("gpt-6.1-sol");
    await callback(controller);
    expect(controller.refusedModels()).toEqual([]);
    expect((await controller.models()).default).toBe("gpt-6.1-sol");
    await controller.refuseModel("gpt-6.1-sol");
    await controller.signOut();
    expect(controller.refusedModels()).toEqual([]);
  });
  it("knows a refusal at once and never overwrites a saved list it can't read", async () => {
    const controller = create(); await callback(controller);
    const saving = controller.refuseModel("gpt-6.1-sol");
    expect(controller.refusedModels()).toEqual(["gpt-6.1-sol"]);
    await saving;
    const path = join(directory, "refused-models.json");
    writeFileSync(path, "{not json", { mode: 0o600 });
    await expect(controller.refuseModel("gpt-fixture")).rejects.toThrow();
    expect(readFileSync(path, "utf8")).toBe("{not json");
  });
  it.each(["nonce", "issuer", "audience", "future", "expired", "signature"])("rejects %s identity errors without saving credentials", async (failure) => {
    mode = failure; const controller = create();
    expect(await callback(controller)).toMatchObject({ phase: "failed", message: expect.stringContaining("could not be verified") });
    expect((await controller.snapshot()).authenticated).toBe(false);
    await expect(controller.accessToken()).rejects.toThrow("Continue with ChatGPT");
  });
  it("rejects invalid state and duplicate parameters before touching tokens, then accepts the valid callback once", async () => {
    const controller = create();
    const flow = await begin(controller);
    const url = new URL(authorization.searchParams.get("redirect_uri")!);
    url.search = new URLSearchParams({ state: "bad-state", code: "fixture-code", client_id: "oaiapp_fixture_account_1" }).toString();
    expect((await fetch(url)).status).toBe(400);
    url.searchParams.set("state", authorization.searchParams.get("state")!);
    url.searchParams.append("state", "duplicate");
    expect((await fetch(url)).status).toBe(400);
    expect(calls).toHaveLength(0);
    url.searchParams.delete("state"); url.searchParams.set("state", authorization.searchParams.get("state")!);
    await fetch(url);
    await expect.poll(async () => (await controller.get(flow.flowId!)).phase).toBe("succeeded");
    await expect(fetch(url)).rejects.toThrow();
    expect(calls.filter((call) => call.path.endsWith("/token"))).toHaveLength(1);
  });
  it("rejects malformed targets and foreign hosts without crashing or consuming the legitimate callback", async () => {
    const controller = create(); const flow = await begin(controller);
    const url = new URL(authorization.searchParams.get("redirect_uri")!);
    url.search = new URLSearchParams({ state: authorization.searchParams.get("state")!, code: "fixture-code", client_id: "oaiapp_fixture_account_1" }).toString();
    const send = (path: string, host = url.host) => new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest({ hostname: "127.0.0.1", port: url.port, path, headers: { host } }, (response) => { response.resume(); response.on("end", () => resolve(response.statusCode)); });
      request.on("error", reject); request.end();
    });
    expect(await send("http://[invalid")).toBe(400);
    expect(await send(`//foreign.invalid${url.pathname}${url.search}`)).toBe(400);
    expect(await send(`${url.pathname}${url.search}`, "foreign.invalid")).toBe(400);
    expect(calls).toHaveLength(0);
    expect((await controller.get(flow.flowId!)).phase).toBe("waiting");
    await fetch(url);
    await expect.poll(async () => (await controller.get(flow.flowId!)).phase).toBe("succeeded");
  });
  it("does not exchange declined or incomplete registrations", async () => {
    const controller = create();
    expect((await callback(controller, { error: "access_denied" })).phase).toBe("failed");
    expect(calls).toHaveLength(0);
    expect((await callback(controller, { client_id: "dynamic_agent_client" })).phase).toBe("failed");
    expect(calls).toHaveLength(0);
  });
  it("retries an expired code with its issued client instead of registering another client", async () => {
    const controller = create(); mode = "used-code";
    expect((await callback(controller)).phase).toBe("failed");
    const state = authorization.searchParams.get("state");
    await begin(controller);
    expect(authorization.searchParams.get("client_id")).toBe("oaiapp_fixture_account_1");
    expect(authorization.searchParams.has("agent_name_hint")).toBe(false);
    expect(authorization.searchParams.get("state")).not.toBe(state);
    expect((await controller.snapshot()).authenticated).toBe(false);
  });
  it("retains identity without plan consent but prevents inference and requests explicit consent next time", async () => {
    mode = "no-consent"; const controller = create();
    expect(await callback(controller)).toMatchObject({ phase: "failed", message: expect.stringContaining("not enabled") });
    expect(await controller.snapshot()).toMatchObject({ authenticated: false, account: { email: "fixture@example.invalid" } });
    await expect(controller.accessToken()).rejects.toThrow("not enabled");
    const client = stored().clientId;
    await begin(controller);
    expect(authorization.searchParams.get("client_id")).toBe(client);
    expect(authorization.searchParams.get("prompt")).toBe("consent");
  });
  it("preserves registration + host across sign-out and keeps separate instances on the same host", async () => {
    const controller = create(); await callback(controller);
    const before = stored();
    await controller.signOut();
    const after = stored();
    expect(after.clientId).toBe(before.clientId); expect(after.subject).toBe(before.subject); expect(after.tokens).toBeUndefined();
    expect(calls.find((call) => call.path === "/revoke")?.params.get("token")).toBe("fixture-refresh-private");
    await begin(controller);
    expect(authorization.searchParams.get("client_id")).toBe(before.clientId);
    expect(authorization.searchParams.has("agent_name_hint")).toBe(false);
    expect(authorization.searchParams.get("ext_agent_host_id")).toBe(before.hostId);
    const second = create("account-two"); await begin(second);
    expect(authorization.searchParams.get("client_id")).toBe("dynamic_agent_client");
    expect(authorization.searchParams.get("ext_agent_host_id")).toBe(before.hostId);
  });
  it("names the signed-in account the same way over a renewal of its tokens, by no token, and not at all when signed out", async () => {
    const controller = create();
    expect(controller.turnIdentity()).toBeNull();
    await callback(controller);
    const identity = controller.turnIdentity()!;
    expect(identity.account).toContain(stored().subject);
    expect(JSON.stringify(identity)).not.toContain("private");
    expire(); await controller.accessToken();
    expect(stored().tokens.refresh).toBe("fixture-refresh-rotated");
    expect(controller.turnIdentity()).toEqual(identity);
    await controller.signOut();
    expect(controller.turnIdentity()).toBeNull();
  });
  it("never replaces a returning account with a different verified identity or callback client", async () => {
    const controller = create(); await callback(controller);
    const before = stored(); mode = "subject";
    expect(await callback(controller)).toMatchObject({ phase: "failed", message: expect.stringContaining("different account") });
    expect(stored()).toEqual(before);
    expect((await callback(controller, { client_id: "different-client" })).phase).toBe("failed");
    expect(stored()).toEqual(before);
  });
  it("serializes rotating refresh across controllers and replaces the whole token set once", async () => {
    const controller = create(); await callback(controller); expire();
    const other = create();
    expect(await Promise.all([controller.accessToken(), other.accessToken()])).toEqual(["fixture-access-rotated", "fixture-access-rotated"]);
    const refreshes = calls.filter((call) => call.params.get("grant_type") === "refresh_token");
    expect(refreshes).toHaveLength(1);
    expect(refreshes[0]?.params.has("scope")).toBe(false);
    expect(refreshes[0]?.params.get("client_id")).toBe("oaiapp_fixture_account_1");
    expect(stored().tokens.refresh).toBe("fixture-refresh-rotated");
    expect(stored().tokens.scopes).toContain("chatgpt.tokens.use.direct");
  });
  it("serializes refresh across separate runtime processes sharing the same private account", async () => {
    const controller = create(); await callback(controller); expire();
    const script = `import { ChatGptPlanAuthController } from ${JSON.stringify(new URL("./chatgpt-plan-auth.ts", import.meta.url).href)};
      const auth = new ChatGptPlanAuthController(${JSON.stringify({ directory, testServerUrl: origin })});
      process.stdout.write(await auth.accessToken()); await auth.dispose();`;
    const run = () => promisify(execFile)(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], { timeout: 15_000, env: { ...process.env, HOME: home, USERPROFILE: home } });
    const results = await Promise.all([run(), run()]);
    expect(results.map((result) => result.stdout)).toEqual(["fixture-access-rotated", "fixture-access-rotated"]);
    expect(calls.filter((call) => call.params.get("grant_type") === "refresh_token")).toHaveLength(1);
  });
  const renewals = () => calls.filter((call) => call.params.get("grant_type") === "refresh_token");
  it("renews a token that ends soon, and keeps using it while ChatGPT can't renew it for the moment", async () => {
    const controller = create(); await callback(controller);
    expire(4 * 60_000); mode = "refresh-server-error";
    expect(await controller.accessToken()).toBe("fixture-access-private");
    expect(await controller.accessToken(), "asked once, not once a turn").toBe("fixture-access-private");
    expect(renewals()).toHaveLength(1);
    mode = "success";
    expect(await create().accessToken()).toBe("fixture-access-rotated");

    expire(4 * 60_000); mode = "refresh-jwks-unavailable";
    expect(await create().accessToken()).toBe("fixture-access-rotated");
    expect(renewals()).toHaveLength(2);
    expire(5_000);
    await expect(create().accessToken(), "too close to its end to start a turn").rejects.toThrow("identity keys are unavailable");
  });
  it("still signs out at once when ChatGPT refuses the renewal for good, though the token has minutes left", async () => {
    const controller = create(); await callback(controller);
    expire(4 * 60_000); mode = "refresh-revoked";
    await expect(controller.accessToken()).rejects.toThrow("Continue with ChatGPT");
    expect(stored().tokens).toBeUndefined();
  });
  it("saves a renewed token again when the disk refuses it, without a second renewal", async () => {
    const controller = create(); await callback(controller); expire();
    const write = vi.mocked(atomic.writeFileAtomic);
    const refuse = () => { throw new Error("ENOSPC"); };
    write.mockImplementationOnce(refuse);
    expect(await controller.accessToken()).toBe("fixture-access-rotated");
    expect(stored().tokens.refresh).toBe("fixture-refresh-rotated");

    const record = stored(); record.tokens = { ...record.tokens, access: "old", refresh: "old-refresh", expiresAt: Date.now() - 1000 };
    writeFileSync(join(directory, "credentials.json"), JSON.stringify(record), { mode: 0o600 });
    write.mockImplementationOnce(refuse).mockImplementationOnce(refuse).mockImplementationOnce(refuse);
    expect(await controller.accessToken()).toBe("fixture-access-rotated");
    expect(stored().tokens.refresh, "the disk took none of the three tries").toBe("old-refresh");
    expect(await controller.accessToken()).toBe("fixture-access-rotated");
    expect(stored().tokens.refresh).toBe("fixture-refresh-rotated");
    expect(renewals()).toHaveLength(2);
  });
  it("never sends a used refresh token when the disk refuses two renewals in a row", async () => {
    const controller = create(); await callback(controller); expire(); mode = "refresh-short";
    const write = vi.mocked(atomic.writeFileAtomic), save = write.getMockImplementation();
    write.mockImplementation(() => { throw new Error("ENOSPC"); });
    try {
      expect(await controller.accessToken()).toBe("fixture-access-1");
      expect(await controller.accessToken()).toBe("fixture-access-2");
      expect(stored().tokens.refresh).toBe("fixture-refresh-private");
    } finally { if (save) write.mockImplementation(save); else write.mockReset(); }
    expect(await controller.accessToken()).toBe("fixture-access-3");
    expect(renewals().map((call) => call.params.get("refresh_token"))).toEqual(["fixture-refresh-private", "fixture-refresh-1", "fixture-refresh-2"]);
    expect(stored().tokens.refresh).toBe("fixture-refresh-3");
  });
  it("revokes the renewed token at sign-out when the disk never took it", async () => {
    const controller = create(); await callback(controller); expire();
    const refuse = () => { throw new Error("ENOSPC"); };
    vi.mocked(atomic.writeFileAtomic).mockImplementationOnce(refuse).mockImplementationOnce(refuse).mockImplementationOnce(refuse);
    await controller.accessToken();
    expect(stored().tokens.refresh).toBe("fixture-refresh-private");
    await controller.signOut();
    expect(calls.find((call) => call.path === "/revoke")!.params.get("token")).toBe("fixture-refresh-rotated");
    expect(stored().tokens).toBeUndefined();
    await expect(controller.accessToken()).rejects.toThrow("Continue with ChatGPT");
  });
  it.each([["none", 0], ["half", 7]])("leaves no lock behind when a full disk takes %s of its owner's name", async (_part, bytes) => {
    const controller = create(); await callback(controller);
    const write = vi.mocked(fs.writeFileSync), real = write.getMockImplementation()!;
    let refused = 0, left = "unread";
    write.mockImplementation((file, data, options) => {
      if (typeof file !== "number") return real(file, data, options);
      refused++;
      fs.writeSync(file, String(data).slice(0, bytes));
      throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
    });
    vi.mocked(atomic.writeFileAtomic).mockImplementationOnce(() => { left = readFileSync(join(directory, ".credentials.lock"), "utf8"); });
    try {
      expect(await controller.accessToken()).toBe("fixture-access-private");
      await controller.refuseModel("gpt-fixture");
    } finally { write.mockImplementation(real); }
    expect(refused).toBe(2);
    expect(left, "no half name that another process could misread").toBe("");
    expect(existsSync(join(directory, ".credentials.lock"))).toBe(false);
  });
  describe("a lock its process left behind", () => {
    const lock = () => join(directory, ".credentials.lock");
    const deadPid = async () => {
      const child = promisify(execFile)(process.execPath, ["-e", ""]); const { pid } = child.child; await child; return pid!;
    };
    const leave = (owner: string, minutesOld = 0) => {
      writeFileSync(lock(), owner, { mode: 0o600 });
      const at = new Date(Date.now() - minutesOld * 60_000); utimesSync(lock(), at, at);
    };
    it("is taken over at once when that process is gone, by one caller at a time", async () => {
      const controller = create(); await callback(controller); expire();
      leave(`${await deadPid()} ${hostname()} x`);
      expect(await Promise.all([controller.accessToken(), create().accessToken(), create().accessToken()])).toEqual(Array(3).fill("fixture-access-rotated"));
      expect(renewals()).toHaveLength(1);
      expect(existsSync(lock())).toBe(false);
      expect(existsSync(`${lock()}.clearing`)).toBe(false);
    });
    it("is taken over when the same process id is this one after a restart", async () => {
      const controller = create(); await callback(controller);
      leave(`${process.pid} ${hostname()} x`, 24 * 60);
      expect(await controller.accessToken()).toBe("fixture-access-private");
    });
    it.each([
      ["an owner that still runs", () => `${process.ppid} ${hostname()} x`, 60],
      ["an owner on another host", () => `999999999 another-host x`, 1],
      ["an owner that has not written its name yet", () => "", 0],
    ])("stays with %s", async (_who, owner, minutes) => {
      const controller = create(); await callback(controller);
      leave(owner(), minutes);
      const waiting = controller.accessToken();
      expect(await Promise.race([waiting, new Promise((resolve) => setTimeout(() => resolve("still waiting"), 300))])).toBe("still waiting");
      expect(readFileSync(lock(), "utf8")).toBe(owner());
      utimesSync(lock(), new Date(0), new Date(0));
      if (_who === "an owner that still runs") leave(`${await deadPid()} ${hostname()} x`);
      expect(await waiting).toBe("fixture-access-private");
    });
  });
  it("retains credentials on temporary refresh failure but clears tokens on terminal revocation", async () => {
    const controller = create(); await callback(controller); expire();
    const before = stored(); mode = "refresh-server-error";
    await expect(controller.accessToken()).rejects.toThrow("saved account has not been removed");
    expect(stored()).toEqual(before);
    mode = "refresh-revoked";
    await expect(controller.accessToken()).rejects.toThrow("Continue with ChatGPT");
    expect(stored().tokens).toBeUndefined(); expect(stored().clientId).toBe(before.clientId);
  });
  it("does not consume a refresh token when its successor cannot be verified because JWKS are unavailable", async () => {
    const controller = create(); await callback(controller); expire();
    const before = stored(); mode = "refresh-jwks-unavailable";
    await expect(controller.accessToken()).rejects.toThrow("identity keys are unavailable");
    expect(calls.filter((call) => call.params.get("grant_type") === "refresh_token")).toHaveLength(0);
    expect(stored()).toEqual(before);
    mode = "refresh-id-valid";
    expect(await controller.accessToken()).toBe("fixture-access-rotated");
    expect(stored().tokens.refresh).toBe("fixture-refresh-rotated");
    const exchangeIndex = calls.findIndex((call) => call.params.get("grant_type") === "refresh_token");
    expect(calls.slice(exchangeIndex + 1).filter((call) => call.path.endsWith("jwks.json"))).toHaveLength(0);
  });
  it.each(["refresh-id-invalid", "refresh-id-subject", "refresh-id-malformed"])("clears consumed tokens on %s without losing the account mapping or replaying refresh", async (failure) => {
    const controller = create(); await callback(controller); expire();
    const before = stored(); mode = failure;
    await expect(controller.accessToken()).rejects.toThrow("Continue with ChatGPT again");
    expect(stored().tokens).toBeUndefined();
    expect(stored().clientId).toBe(before.clientId); expect(stored().subject).toBe(before.subject);
    await expect(controller.accessToken()).rejects.toThrow("Continue with ChatGPT");
    expect(calls.filter((call) => call.params.get("grant_type") === "refresh_token")).toHaveLength(1);
  });
  it("clears local tokens and reports when remote revocation could not be confirmed", async () => {
    const controller = create(); await callback(controller); mode = "revoke-fails";
    await expect(controller.signOut()).rejects.toThrow("Signed out locally");
    expect(stored().tokens).toBeUndefined();
  });
  it("cancels an exchange in progress without persisting late credentials", async () => {
    const controller = create(); mode = "slow-exchange";
    const flow = await begin(controller);
    const url = new URL(authorization.searchParams.get("redirect_uri")!);
    url.search = new URLSearchParams({ state: authorization.searchParams.get("state")!, code: "fixture-code", client_id: "oaiapp_fixture_account_1" }).toString();
    await fetch(url); await controller.cancel();
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect((await controller.get(flow.flowId!)).phase).toBe("cancelled");
    expect((await controller.snapshot()).authenticated).toBe(false);
  });
  it("shares one pending listener for concurrent starts and never opens arbitrary test endpoints", async () => {
    const controller = create();
    const [a, b] = await Promise.all([controller.start(), controller.start()]);
    expect(a.flowId).toBe(b.flowId);
    expect(() => new ChatGptPlanAuthController({ directory, testServerUrl: "https://untrusted.invalid" })).toThrow("loopback");
  });
});
