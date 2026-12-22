import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { WorkspaceMoveInStatus } from "../shared/workspace-backup.ts";
import { resolveRequestAuth } from "./request-auth.ts";
import { SessionRegistry } from "./sessions.ts";
import { applyPendingWorkspaceRestore, createWorkspaceBackup, readLastWorkspaceRestore } from "./workspace-backup.ts";
import { createWorkspaceBackupRoutes } from "./workspace-backup-http.ts";
import { moveInFetch } from "./workspace-backup-move-in-address.ts";
import { pullMoveInBackup, type MoveInPullOptions } from "./workspace-backup-move-in.ts";

const PASSWORD = "fixture password 123";
const EXPORT_ID = "11111111-1111-4111-8111-111111111111";
const TOKEN = "fixture_move_out_token";
const BYTES = Buffer.from(Array.from({ length: 300_000 }, (_value, index) => index % 251));
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

let root: string;
const servers: Server[] = [];
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "seira-move-in-")); });
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
  rmSync(root, { recursive: true, force: true });
});

async function serve(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const from = (req: IncomingMessage) => Number(/^bytes=(\d+)-$/.exec(req.headers.range ?? "")?.[1]);
const partial = (start: number, total = BYTES.length) => ({ "content-range": `bytes ${start}-${total - 1}/${total}`, "content-length": total - start });

describe("the pull", () => {
  const pull = (origin: string, extra: Partial<MoveInPullOptions> = {}, hash = sha256(BYTES)) => pullMoveInBackup(
    { origin, exportId: EXPORT_ID, token: TOKEN, sha256: hash },
    { file: join(root, "pulled"), maxBytes: 10_000_000, signal: new AbortController().signal, fetch: moveInFetch({ allowLoopback: true }), firstWaitMs: 1, ...extra },
  );

  it("resumes after each cut from the bytes it holds, and sends the sign-in each time", async () => {
    const starts: number[] = [];
    const origin = await serve((req, res) => {
      const start = from(req);
      starts.push(start);
      expect(req.url).toBe(`/api/workspace-backup/download/${EXPORT_ID}`);
      expect(req.headers.authorization).toBe(`Bearer ${TOKEN}`);
      res.writeHead(206, partial(start));
      if (starts.length < 3) res.write(BYTES.subarray(start, start + 100_000), () => setTimeout(() => res.destroy(), 20));
      else res.end(BYTES.subarray(start));
    });
    const seen: number[] = [];
    await expect(pull(origin, { onProgress: (received) => seen.push(received) })).resolves.toEqual({ bytes: BYTES.length });
    expect(starts).toHaveLength(3);
    expect(starts[0]).toBe(0);
    expect(starts[1]).toBeGreaterThan(0);
    expect(starts[2]).toBeGreaterThan(starts[1]!);
    expect(readFileSync(join(root, "pulled")).equals(BYTES)).toBe(true);
    expect(statSync(join(root, "pulled")).mode & 0o777).toBe(process.platform === "win32" ? 0o666 : 0o600);
    expect(seen.at(-1)).toBe(BYTES.length);
  });

  it("starts over when a proxy drops the Range header", async () => {
    let asked = 0;
    const origin = await serve((_req, res) => {
      asked += 1;
      res.writeHead(200, { "content-length": BYTES.length });
      if (asked === 1) res.write(BYTES.subarray(0, 50_000), () => setTimeout(() => res.destroy(), 20));
      else res.end(BYTES);
    });
    await pull(origin);
    expect(asked).toBe(2);
    expect(readFileSync(join(root, "pulled")).equals(BYTES)).toBe(true);
  });

  it("tries again after a server error and after a silent connection", async () => {
    let asked = 0;
    const origin = await serve((req, res) => {
      asked += 1;
      if (asked === 1) { res.writeHead(503); res.end("busy"); return; }
      if (asked === 2) return;
      res.writeHead(206, partial(from(req)));
      res.end(BYTES.subarray(from(req)));
    });
    await pull(origin, { idleMs: 100 });
    expect(asked).toBe(3);
  });

  it("stops after a fixed number of tries without new bytes", async () => {
    let asked = 0;
    const origin = await serve((_req, res) => { asked += 1; res.destroy(); });
    await expect(pull(origin)).rejects.toThrow("kept breaking");
    expect(asked).toBe(6);
  });

  it("stops after 200 connections when each one brings only a byte", async () => {
    let asked = 0;
    const origin = await serve((req, res) => {
      asked += 1;
      const start = from(req);
      res.writeHead(206, { "content-range": `bytes ${start}-${start}/${BYTES.length}`, "content-length": 1 });
      res.end(BYTES.subarray(start, start + 1));
    });
    await expect(pull(origin)).rejects.toThrow("kept breaking");
    expect(asked).toBe(200);
  }, 20_000);

  it("keeps a slow connection that still sends", async () => {
    let asked = 0;
    const origin = await serve((_req, res) => {
      asked += 1;
      res.writeHead(206, partial(0));
      let sent = 0;
      const timer = setInterval(() => {
        res.write(BYTES.subarray(sent, sent += 30_000));
        if (sent >= BYTES.length) { clearInterval(timer); res.end(); }
      }, 100);
    });
    await pull(origin, { idleMs: 600 });
    expect(asked).toBe(1);
  });

  it.each<[string, RequestListener, string]>([
    ["an ended sign-in", (_req, res) => { res.writeHead(401); res.end(); }, "no longer offers"],
    ["an answer without a size", (_req, res) => { res.writeHead(200); res.write("x"); res.end(); }, "form that can be checked"],
    ["a compressed answer", (_req, res) => { res.writeHead(206, { ...partial(0), "content-encoding": "gzip" }); res.end(BYTES); }, "form that can be checked"],
    ["a part that does not start where it was asked", (_req, res) => { res.writeHead(206, partial(7)); res.end(BYTES.subarray(7)); }, "form that can be checked"],
    ["a file over the limit", (_req, res) => { res.writeHead(206, partial(0, 10_000_001)); res.end(); }, "larger than this server accepts"],
    ["more bytes than announced", (_req, res) => { res.writeHead(206, { "content-range": "bytes 0-9/10" }); res.end(BYTES); }, "changed on the old server"],
    ["a redirect to another address", (_req, res) => { res.writeHead(302, { location: "http://10.0.0.1/" }); res.end(); }, "sent the download to another address"],
  ])("does not try again after %s", async (_label, handler, text) => {
    let asked = 0;
    const origin = await serve((req, res) => { asked += 1; handler(req, res); });
    await expect(pull(origin)).rejects.toThrow(text);
    expect(asked).toBe(1);
  });

  it("stops when the file on the old server changes size between two connections", async () => {
    let asked = 0;
    const origin = await serve((req, res) => {
      asked += 1;
      if (asked > 1) { res.writeHead(206, partial(from(req), BYTES.length + 1)); res.end(); return; }
      res.writeHead(206, partial(0));
      res.write(BYTES.subarray(0, 1000), () => setTimeout(() => res.destroy(), 20));
    });
    await expect(pull(origin)).rejects.toThrow("changed on the old server");
  });

  it("refuses a file whose hash is different", async () => {
    const origin = await serve((_req, res) => { res.writeHead(206, partial(0)); res.end(BYTES); });
    await expect(pull(origin, {}, "0".repeat(64))).rejects.toMatchObject({ status: 422 });
  });

  it("stops before the first byte when the disk is too full", async () => {
    const origin = await serve((_req, res) => { res.writeHead(206, partial(0)); res.end(BYTES); });
    const onProgress = vi.fn();
    await expect(pull(origin, { onProgress, statfs: () => ({ bavail: 1, bsize: 4096 }) })).rejects.toThrow("free disk space here");
    expect(onProgress).not.toHaveBeenCalled();
  });

  it("stops at once when it is told to, also while it waits for the next try", async () => {
    const stop = new AbortController();
    const origin = await serve((_req, res) => { res.destroy(); setTimeout(() => stop.abort(), 50); });
    await expect(pull(origin, { signal: stop.signal, firstWaitMs: 60_000 })).rejects.toThrow("The move was stopped.");
  });
});

describe("the route", () => {
  /** One Seira server that serves only the backup routes, with real archives. */
  async function workspace(name: string, extra: Partial<Parameters<typeof createWorkspaceBackupRoutes>[0]> = {}) {
    const dataDir = join(root, name);
    mkdirSync(dataDir);
    const sessions = new SessionRegistry({ file: join(root, `${name}-sessions.json`) });
    const admin = sessions.issue({ label: "Fixture admin", scopes: ["admin", "client"] });
    const authenticate = (req: IncomingMessage) => resolveRequestAuth(req, { sessions, cookieName: "fixture", streamPath: "/api/events", url: new URL(req.url!, "http://localhost") });
    const routes = createWorkspaceBackupRoutes({
      dataDir, appVersion: "0.1.71", restored: {},
      readBody: async (req) => { const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk as Buffer); return JSON.parse(Buffer.concat(chunks).toString() || "{}"); },
      authorized: (req) => Boolean(authenticate(req).auth?.scopes.includes("admin")),
      status: () => ({ busy: false, pendingRestore: false }),
      exclusive: (work) => work(),
      moveOut: { issue: (exportId, expiresAt) => sessions.issueMoveOut({ exportId, expiresAt }), revoke: (exportId) => sessions.revokeMoveOuts(exportId), watch: (sessionId, ended) => sessions.onSessionRevoked((id) => { if (id === sessionId) ended(); }) },
      ...extra,
    });
    const url = await serve(async (req, res) => {
      const gate = authenticate(req);
      if (!gate.auth) { res.writeHead(gate.status); res.end("{}"); return; }
      await routes(req, res, new URL(req.url!, "http://localhost").pathname, gate.auth);
    });
    const call = async (method: string, path: string, body?: unknown, token = admin.token) => {
      const response = await fetch(`${url}/api/workspace-backup/${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() as Record<string, any> };
    };
    const settled = async (id: string) => {
      let status!: WorkspaceMoveInStatus;
      await vi.waitFor(async () => {
        status = (await call("GET", `move-in/${id}`)).body as WorkspaceMoveInStatus;
        expect(status.state).not.toBe("pulling");
      }, { timeout: 10_000 });
      return status;
    };
    const uploads = () => { const folder = join(dataDir, ".backups", "uploads"); return existsSync(folder) ? readdirSync(folder) : []; };
    return { dataDir, sessions, admin, url, call, settled, uploads, pulling: routes.pulling };
  }

  const request = (address: string, extra: Record<string, unknown> = {}) => ({ address, id: EXPORT_ID, token: TOKEN, sha256: sha256(BYTES), ...extra });
  beforeEach(() => { vi.stubEnv("SEIRA_TEST_LINKED_LOOPBACK", "1"); });

  it("pulls a real export through a broken connection, then validates and restores it like an upload", async () => {
    const old = await workspace("old");
    writeFileSync(join(old.dataDir, "note.txt"), "from the old server");
    const exported = (await old.call("POST", "export", { password: PASSWORD })).body;
    const grant = (await old.call("POST", "move-out", { id: exported.id })).body;
    let asked = 0;
    const address = await serve(async (req, res) => {
      asked += 1;
      const answer = await fetch(`${old.url}${req.url}`, { headers: { authorization: req.headers.authorization!, range: req.headers.range! } });
      const bytes = Buffer.from(await answer.arrayBuffer());
      res.writeHead(answer.status, Object.fromEntries([...answer.headers].filter(([name]) => name.startsWith("content-"))));
      if (asked === 1) res.write(bytes.subarray(0, Math.floor(bytes.length / 2)), () => setTimeout(() => res.destroy(), 20));
      else res.end(bytes);
    });
    const fresh = await workspace("new");
    const started = await fresh.call("POST", "move-in", { address: `${address}/settings`, id: exported.id, token: grant.token, sha256: exported.sha256 });
    expect(started.status).toBe(202);
    expect(await fresh.settled(started.body.id)).toEqual({ state: "ready", received: exported.bytes, total: exported.bytes });
    expect(asked).toBe(3);
    const preview = await fresh.call("POST", "preview", { id: started.body.id, password: PASSWORD });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect((await fresh.call("POST", "restore", { id: preview.body.id, confirmation: "REPLACE" })).body).toMatchObject({ restartRequired: true });
  }, 20_000);

  describe("routines at the old server", () => {
    const routines = (on: number) => JSON.stringify({ version: 1, runs: [], routines: Array.from({ length: on }, (_, index) => ({ id: `r${index}`, enabled: true, name: "PLANTED-NAME" })) });
    /** Moves a real export from `old` to `fresh` and gives the receipt of the installed restore, as a restarted server reads it. */
    async function moved(old: Awaited<ReturnType<typeof workspace>>, fresh: Awaited<ReturnType<typeof workspace>>, address = old.url) {
      const exported = (await old.call("POST", "export", { password: PASSWORD })).body;
      const grant = (await old.call("POST", "move-out", { id: exported.id })).body;
      const { body } = await fresh.call("POST", "move-in", { address, id: exported.id, token: grant.token, sha256: exported.sha256 });
      expect(await fresh.settled(body.id)).toMatchObject({ state: "ready" });
      const preview = await fresh.call("POST", "preview", { id: body.id, password: PASSWORD });
      expect((await fresh.call("POST", "restore", { id: preview.body.id, confirmation: "REPLACE" })).status).toBe(200);
      const applied = applyPendingWorkspaceRestore(fresh.dataDir);
      const receipt = readLastWorkspaceRestore(fresh.dataDir)!;
      expect(applied.oldServerRoutines).toEqual(receipt.oldServerRoutines);
      return receipt;
    }

    it("says that they were on, by number only, and leaves the restored ones off", async () => {
      const old = await workspace("old", { routinesOn: () => 2 });
      writeFileSync(join(old.dataDir, "routines.json"), routines(2));
      const fresh = await workspace("new", { routinesOn: () => 1 });
      writeFileSync(join(fresh.dataDir, "routines.json"), routines(1));
      const receipt = await moved(old, fresh);
      expect(receipt.oldServerRoutines).toEqual({ on: 2 });
      expect(receipt.needsAction).toEqual([{ kind: "routines-on", count: 2 }]);
      expect(JSON.stringify(receipt)).not.toContain("PLANTED-NAME");
      expect(JSON.parse(readFileSync(join(fresh.dataDir, "routines.json"), "utf8")).routines.every((routine: { enabled: boolean }) => !routine.enabled)).toBe(true);
      const restarted = await workspace("restarted", { restored: receipt });
      expect((await restarted.call("GET", "status")).body.oldServerRoutines).toEqual({ on: 2 });
    });

    it("says none when the old server has none on", async () => {
      expect((await moved(await workspace("old", { routinesOn: () => 0 }), await workspace("new"))).oldServerRoutines).toEqual({ on: 0 });
    });

    it("says not checked, and still moves, when the old server goes away after the download", async () => {
      const old = await workspace("old", { routinesOn: () => 2 });
      const address = await serve(async (req, res) => {
        if (req.url!.endsWith("/routines")) { res.destroy(); return; }
        const answer = await fetch(`${old.url}${req.url}`, { headers: { authorization: req.headers.authorization! } });
        res.writeHead(answer.status, Object.fromEntries([...answer.headers].filter(([name]) => name.startsWith("content-"))));
        res.end(Buffer.from(await answer.arrayBuffer()));
      });
      expect((await moved(old, await workspace("new"), address)).oldServerRoutines).toEqual({ on: null });
    });

    it("says not checked for a server that cannot tell", async () => {
      expect((await moved(await workspace("old"), await workspace("new"))).oldServerRoutines).toEqual({ on: null });
    });

    it("does not count on a Team Cloud, where members keep routines private", async () => {
      const old = await workspace("old", { routinesOn: () => 2 });
      const exported = (await old.call("POST", "export", { password: PASSWORD })).body;
      vi.stubEnv("SEIRA_CLOUD_ROLE", "team");
      expect((await old.call("GET", `move-out/${exported.id}/routines`)).status).toBe(404);
    });

    it("answers only for the sign-in's own export, only a number, and only to a read", async () => {
      const old = await workspace("old", { routinesOn: () => 2 });
      const exported = (await old.call("POST", "export", { password: PASSWORD })).body;
      const { token, expiresAt } = (await old.call("POST", "move-out", { id: exported.id })).body;
      expect(await old.call("GET", `move-out/${exported.id}/routines`, undefined, token)).toEqual({ status: 200, body: { on: 2 } });
      expect((await old.call("GET", `move-out/${randomUUID()}/routines`, undefined, token)).status).toBe(403);
      expect((await old.call("POST", `move-out/${exported.id}/routines`, {}, token)).status).toBe(403);
      expect((await old.call("GET", `move-out/${randomUUID()}/routines`)).status).toBe(404);
      expect(old.sessions.authenticate(token)?.expiresAt).toBe(expiresAt);
      const member = old.sessions.issue({ label: "Fixture member", scopes: ["client"] }).token;
      expect((await old.call("GET", `move-out/${exported.id}/routines`, undefined, member)).status).toBe(403);
      await old.call("DELETE", `move-out/${exported.id}`);
      expect((await old.call("GET", `move-out/${exported.id}/routines`, undefined, token)).status).toBe(401);
    });

    it("asks only after the file passed its check", async () => {
      const readOldRoutines = vi.fn(async () => ({ on: 1 }));
      const address = await serve((_req, res) => { res.writeHead(206, partial(0)); res.end(BYTES); });
      const fresh = await workspace("new", { readOldRoutines });
      const wrong = await fresh.call("POST", "move-in", request(address, { sha256: "0".repeat(64) }));
      expect((await fresh.settled(wrong.body.id)).state).toBe("failed");
      expect(readOldRoutines).not.toHaveBeenCalled();
      const right = await fresh.call("POST", "move-in", request(address));
      expect((await fresh.settled(right.body.id)).state).toBe("ready");
      expect(readOldRoutines).toHaveBeenCalledOnce();
    });
  });

  it("deletes the file when its hash is different, says why, and keeps the sign-in off the disk and out of the log", async () => {
    const lines: string[] = [];
    for (const kind of ["log", "warn", "error"] as const) vi.spyOn(console, kind).mockImplementation((...args) => { lines.push(args.join(" ")); });
    const address = await serve((_req, res) => { res.writeHead(206, partial(0)); res.end(BYTES); });
    const fresh = await workspace("new");
    const { body } = await fresh.call("POST", "move-in", request(address, { sha256: "0".repeat(64) }));
    const status = await fresh.settled(body.id);
    expect(status).toMatchObject({ state: "failed", error: expect.stringContaining("does not match") });
    expect(fresh.uploads()).toEqual([]);
    expect((await fresh.call("POST", "preview", { id: body.id, password: PASSWORD })).status).toBe(404);
    expect(lines.join("\n")).not.toContain(TOKEN);
    const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
    for (const entry of files) expect(readFileSync(join(entry.parentPath, entry.name)).includes(TOKEN)).toBe(false);
  });

  it("gives no detail of an internal failure", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const fresh = await workspace("new", { pullMoveIn: async () => { throw new Error("EACCES /private/path"); } });
    const { body } = await fresh.call("POST", "move-in", request("http://127.0.0.1:9"));
    expect((await fresh.settled(body.id)).error).toBe("The backup could not be moved in. Try again.");
    expect(logged).toHaveBeenCalledOnce();
  });

  it("checks the address and every field before any request", async () => {
    const pullMoveIn = vi.fn();
    const fresh = await workspace("new", { pullMoveIn });
    for (const [body, text] of [
      [request("http://10.0.0.1"), "does not use https"],
      [request("https://169.254.169.254"), "not a public internet address"],
      [request("https://user:pw@old.example"), "user name or a password"],
      [request("nonsense"), "not a server address"],
      [request("https://old.example", { id: "../config" }), ""],
      [request("https://old.example", { token: "a\r\nx-other: b" }), "move code is not valid"],
      [request("https://old.example", { sha256: "abc" }), "checksum"],
      [request("https://old.example", { extra: true }), ""],
    ] as const) {
      const refused = await fresh.call("POST", "move-in", body);
      expect(refused.status, JSON.stringify(body)).toBe(400);
      expect(refused.body.error).toContain(text);
    }
    expect(pullMoveIn).not.toHaveBeenCalled();
  });

  /** An old server that sends the first bytes and then nothing. */
  const stalled = () => serve((_req, res) => { res.writeHead(206, partial(0)); res.write(BYTES.subarray(0, 1000)); });
  const underWay = async (fresh: Awaited<ReturnType<typeof workspace>>, id: string) => {
    await vi.waitFor(async () => expect((await fresh.call("GET", `move-in/${id}`)).body).toMatchObject({ state: "pulling", received: 1000, total: BYTES.length }));
  };

  it("refuses a second pull while one is under way, and stops on request", async () => {
    const address = await stalled();
    const fresh = await workspace("new");
    const { body } = await fresh.call("POST", "move-in", request(address));
    await underWay(fresh, body.id);
    expect((await fresh.call("POST", "move-in", request(address))).status).toBe(409);
    expect((await fresh.call("POST", "preview", { id: body.id, password: PASSWORD })).status).toBe(404);
    expect((await fresh.call("DELETE", `move-in/${body.id}`)).body).toEqual({ ended: true });
    expect(fresh.uploads()).toEqual([]);
    expect((await fresh.call("GET", `move-in/${body.id}`)).status).toBe(404);
  });

  it("stops and deletes the file when the sign-in that started the pull ends", async () => {
    const address = await stalled();
    const fresh = await workspace("new");
    const { body } = await fresh.call("POST", "move-in", request(address));
    await underWay(fresh, body.id);
    fresh.sessions.revoke(fresh.admin.session.id);
    await vi.waitFor(() => expect(fresh.uploads()).toEqual([]));
  });

  it("ends at the expiry of the sign-in, and moves with a sign-in that renews", async () => {
    let signal!: AbortSignal;
    const pullMoveIn = vi.fn(async (_source: unknown, options: MoveInPullOptions) => {
      signal = options.signal;
      await new Promise((resolve) => options.signal.addEventListener("abort", resolve));
      throw new Error("stopped");
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fresh = await workspace("new", { pullMoveIn: pullMoveIn as unknown as typeof pullMoveInBackup });
    const record = fresh.sessions.record(fresh.admin.session.id)!;
    record.token = true; // the request itself then does not renew it
    record.expiresAt = Date.now() + 700;
    expect((await fresh.call("POST", "move-in", request("http://127.0.0.1:9"))).status).toBe(202);
    record.expiresAt = Date.now() + 1_800;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(signal.aborted).toBe(false);
    await vi.waitFor(() => expect(signal.aborted).toBe(true), { timeout: 3_000 });
  });

  it("ends after an hour", async () => {
    const delays: number[] = [];
    const real = globalThis.setTimeout;
    const fresh = await workspace("new", { pullMoveIn: () => new Promise(() => {}) });
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((handler: () => void, delay?: number) => { delays.push(delay ?? 0); return real(handler, delay); }) as typeof setTimeout);
    await fresh.call("POST", "move-in", request("http://127.0.0.1:9"));
    expect(delays.some((delay) => delay > 59 * 60_000 && delay <= 60 * 60_000)).toBe(true);
  });

  it("names a pull in the status to the person who started it, and reports it to the server only while it runs", async () => {
    const address = await stalled();
    const fresh = await workspace("new");
    const { body } = await fresh.call("POST", "move-in", request(address));
    await underWay(fresh, body.id);
    expect(fresh.pulling()).toBe(true);
    expect((await fresh.call("GET", "status")).body.moveInId).toBe(body.id);
    const other = fresh.sessions.issue({ label: "Fixture other admin", scopes: ["admin", "client"] }).token;
    expect((await fresh.call("GET", "status", undefined, other)).body).not.toHaveProperty("moveInId");
    await fresh.call("DELETE", `move-in/${body.id}`);
    expect(fresh.pulling()).toBe(false);
    expect((await fresh.call("GET", "status")).body).not.toHaveProperty("moveInId");
  });

  it("still names a pull that arrived or failed, until it is validated or deleted", async () => {
    const old = await workspace("old");
    const exported = (await old.call("POST", "export", { password: PASSWORD })).body;
    const { token } = (await old.call("POST", "move-out", { id: exported.id })).body;
    const fresh = await workspace("new");
    const named = async () => (await fresh.call("GET", "status")).body.moveInId;
    const wrong = (await fresh.call("POST", "move-in", { address: old.url, id: exported.id, token, sha256: "0".repeat(64) })).body.id;
    expect((await fresh.settled(wrong)).state).toBe("failed");
    expect(await named()).toBe(wrong);
    await fresh.call("DELETE", `move-in/${wrong}`);
    expect(await named()).toBeUndefined();
    const { id } = (await fresh.call("POST", "move-in", { address: old.url, id: exported.id, token, sha256: exported.sha256 })).body;
    expect((await fresh.settled(id)).state).toBe("ready");
    expect(await named()).toBe(id);
    const staged = (await fresh.call("POST", "preview", { id, password: PASSWORD })).body.id;
    expect(await named()).toBeUndefined();
    expect(existsSync(join(fresh.dataDir, ".backups", staged))).toBe(true);
    const other = fresh.sessions.issue({ label: "Fixture other admin", scopes: ["admin", "client"] }).token;
    expect((await fresh.call("DELETE", `move-in/${staged}`, undefined, other)).status).toBe(404);
    expect((await fresh.call("DELETE", `move-in/${staged}`)).status).toBe(200);
    expect(existsSync(join(fresh.dataDir, ".backups", staged))).toBe(false);
  }, 20_000);

  it("does not let failed pulls fill the places for backup files", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fresh = await workspace("new", { pullMoveIn: async () => { throw new Error("fixture"); } });
    for (let index = 0; index < 4; index += 1) {
      const { token } = fresh.sessions.issue({ label: `Fixture admin ${index}`, scopes: ["admin", "client"] });
      expect((await fresh.call("POST", "move-in", request("http://127.0.0.1:9"), token)).status).toBe(202);
    }
    expect((await fresh.call("POST", "move-in", request("http://127.0.0.1:9"))).status).toBe(202);
  });

  it("is only for the admin who started it", async () => {
    const address = await stalled();
    const fresh = await workspace("new");
    const member = fresh.sessions.issue({ label: "Fixture member", scopes: ["client"] }).token;
    const other = fresh.sessions.issue({ label: "Fixture other admin", scopes: ["admin", "client"] }).token;
    const moveOut = fresh.sessions.issueMoveOut({ exportId: randomUUID(), expiresAt: Date.now() + 60_000 }).token;
    for (const token of [member, moveOut]) expect((await fresh.call("POST", "move-in", request(address), token)).status).toBe(403);
    const { body } = await fresh.call("POST", "move-in", request(address));
    await underWay(fresh, body.id);
    expect((await fresh.call("GET", `move-in/${body.id}`, undefined, other)).status).toBe(404);
    expect((await fresh.call("DELETE", `move-in/${body.id}`, undefined, other)).status).toBe(404);
    expect((await fresh.call("DELETE", `move-in/${body.id}`)).status).toBe(200);
  });

  it("does not take an uploaded file for a pulled one", async () => {
    const fresh = await workspace("new");
    const source = join(root, "source");
    mkdirSync(source);
    const file = await createWorkspaceBackup(source, { password: PASSWORD });
    const uploaded = await fetch(`${fresh.url}/api/workspace-backup/upload`, { method: "POST", headers: { authorization: `Bearer ${fresh.admin.token}` }, body: readFileSync(file.path) }).then((response) => response.json()) as { id: string };
    expect((await fresh.call("GET", `move-in/${uploaded.id}`)).status).toBe(404);
  });
});
