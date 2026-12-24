import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as atomic from "../atomic.ts";
import { redactSecretsInText } from "../redact.ts";
import { FAKE_ESTATES, fakeEstateService } from "../testing/fake-estate-service.ts";
import { createEstateConnection, type EstateConnection, ESTATE_CODE_WARNING, ESTATE_CONNECTION_FILE } from "./estate-connection.ts";
import { createEstateService, ESTATE_CREDENTIAL, ESTATE_SERVICE_DEFAULT, estateServiceOrigin, newEstateCredential } from "./estate-service.ts";

const DAY = 24 * 60 * 60_000;
const START = Date.parse("2030-01-01T00:00:00Z");
let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seira-estates-"));
  file = join(dir, ESTATE_CONNECTION_FILE);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: START });
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

const onDisk = () => JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
const use = (connection: EstateConnection) => connection.withCredential(async (credential) => credential);
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

function setup(options: Parameters<typeof fakeEstateService>[0] = {}) {
  const fake = fakeEstateService(options);
  const lines: string[] = [];
  const open = (origin = FAKE_ESTATES) => createEstateConnection({ dataDir: dir, service: createEstateService(origin, fake.fetch), log: (line) => lines.push(line) });
  const admin = { live: true };
  const starter = { sessionId: "s1", stillAdmin: () => admin.live };
  return { fake, lines, open, admin, starter, connection: open() };
}

async function connected(options: Parameters<typeof fakeEstateService>[0] = {}) {
  const f = setup(options);
  await f.connection.start(f.starter);
  f.fake.decide("approved");
  await pass(5_000);
  expect(f.connection.status("s1").state).toBe("connected");
  return { ...f, first: (await use(f.connection))! };
}

describe("approval", () => {
  it("connects once the person approves the code, and keeps the credential owner-only", async () => {
    const f = setup();
    expect(await f.connection.start(f.starter)).toEqual({
      state: "pending", expiresAt: START + 600_000,
      code: { userCode: "ABCD-1000", verificationUrl: `${FAKE_ESTATES}/connect`, warning: ESTATE_CODE_WARNING },
    });
    await pass(5_000);
    expect(f.connection.status("s1").state).toBe("pending");
    expect(existsSync(file)).toBe(false);
    f.fake.decide("approved");
    await pass(5_000);
    expect(f.connection.status("s1")).toEqual({ state: "connected", approvedAt: START + 10_000, endsAt: START + 10_000 + 30 * DAY });
    expect(await use(f.connection)).toMatch(ESTATE_CREDENTIAL);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual([ESTATE_CONNECTION_FILE]);
  });

  it("shows the code only to the session that asked for it", async () => {
    const f = setup();
    await f.connection.start(f.starter);
    expect(f.connection.status("s2")).toEqual({ state: "pending", expiresAt: START + 600_000 });
  });

  it("stores nothing after a denial", async () => {
    const f = setup();
    await f.connection.start(f.starter);
    f.fake.decide("denied");
    await pass(5_000);
    expect(f.connection.status("s1")).toEqual({ state: "ended", reason: "denied" });
    expect(await use(f.connection)).toBeNull();
    expect(existsSync(file)).toBe(false);
    const polls = f.fake.calls.length;
    await pass(600_000);
    expect(f.fake.calls).toHaveLength(polls);
  });

  it("ends a code after 10 minutes, even when the service names a longer time and approves late", async () => {
    const f = setup({ expiresIn: 86_400 });
    await f.connection.start(f.starter);
    await pass(599_000);
    expect(f.connection.status("s1").state).toBe("pending");
    f.fake.decide("approved");
    await pass(1_000);
    expect(f.connection.status("s1")).toEqual({ state: "ended", reason: "code_expired" });
    expect(f.fake.connections[0]!.state).toBe("ended");
    expect(existsSync(file)).toBe(false);
  });

  it("ends when the service says that the code has expired", async () => {
    const f = setup();
    await f.connection.start(f.starter);
    f.fake.decide("expired");
    await pass(5_000);
    expect(f.connection.status("s1")).toEqual({ state: "ended", reason: "code_expired" });
  });

  it("keeps the interval, and waits 5 seconds longer after slow_down or no answer", async () => {
    const f = setup();
    const polls = () => f.fake.calls.filter((call) => call.method === "GET").length;
    await f.connection.start(f.starter);
    await pass(4_999);
    expect(polls()).toBe(0);
    f.fake.state.slowDown = true;
    await pass(1);
    expect(polls()).toBe(1);
    f.fake.state.slowDown = false;
    await pass(9_999);
    expect(polls()).toBe(1);
    f.fake.state.loseAnswerTo = "GET ";
    f.fake.decide("approved");
    await pass(1);
    expect(polls()).toBe(2);
    expect(f.connection.status("s1").state).toBe("pending");
    f.fake.state.loseAnswerTo = null;
    await pass(14_999);
    expect(polls()).toBe(2);
    await pass(1);
    expect(f.connection.status("s1").state).toBe("connected");
  });

  it("connects nothing when the admin who started has left by then", async () => {
    const f = setup();
    await f.connection.start(f.starter);
    f.fake.decide("approved");
    f.admin.live = false;
    await pass(5_000);
    expect(f.connection.status("s1")).toEqual({ state: "ended", reason: "starter_left" });
    expect(f.fake.connections[0]!.state).toBe("ended");
    expect(existsSync(file)).toBe(false);
  });

  it("lets a newer start replace an open code, and refuses a start while connected", async () => {
    const f = setup();
    await f.connection.start(f.starter);
    expect(await f.connection.start({ ...f.starter, sessionId: "s2" })).toMatchObject({ code: { userCode: "ABCD-1001" } });
    expect(f.fake.connections[0]!.state).toBe("ended");
    f.fake.decide("approved");
    await pass(5_000);
    expect(f.connection.status("s2").state).toBe("connected");
    expect(await f.connection.start(f.starter)).toEqual({ refused: "connected" });
    expect(f.fake.connections).toHaveLength(2);
  });

  it("refuses a code page that is on another origin, or that carries the code", async () => {
    const pages = ["http://estates.example.test/connect", "http://127.0.0.1/connect", "https://other.example.test/connect", "javascript:alert(1)",
      ...["?code=ABCD-1000", "#ABCD-1000", "/ABCD-1000", "/abcd1000", "/a%62cd%2D1000", "/%E0%A4%A"].map((end) => `${FAKE_ESTATES}/connect${end}`)];
    for (const verificationUrl of pages) {
      const f = setup({ verificationUrl });
      expect(await f.connection.start(f.starter)).toEqual({ refused: "unavailable" });
      expect(f.connection.status("s1")).toEqual({ state: "none" });
    }
  });
});

describe("when something fails", () => {
  // A folder in the file's place makes both the save and the delete fail, for root too.
  const blockFile = () => { rmSync(file, { force: true }); mkdirSync(file); };

  it("still ends the connection at the service when the file can be neither written nor deleted", async () => {
    const f = await connected();
    blockFile();
    later(30 * DAY);
    expect(f.connection.status("s1")).toEqual({ state: "ended", reason: "idle" });
    await vi.waitFor(() => expect(f.fake.connections[0]!.state).toBe("ended"));
  });

  it("connects nothing when the approval cannot be saved, and leaves no file of a save that failed late", async () => {
    for (const late of [false, true]) {
      const f = setup();
      await f.connection.start(f.starter);
      f.fake.decide("approved");
      const write = vi.spyOn(atomic, "writeFileDurably").mockImplementationOnce((path, data) => {
        if (late) writeFileSync(path, data);
        throw new Error("disk");
      });
      await pass(5_000);
      write.mockRestore();
      expect(f.connection.status("s1")).toEqual({ state: "ended", reason: "not_saved" });
      expect(existsSync(file)).toBe(false);
      expect(f.fake.connections[0]!.state).toBe("ended");
    }
  });

  it("ends the request when a poll throws", async () => {
    const f = setup();
    await f.connection.start({ sessionId: "s1", stillAdmin: () => { throw new Error("sessions"); } });
    f.fake.decide("approved");
    await pass(5_000);
    expect(f.connection.status("s1")).toEqual({ state: "ended", reason: "failed" });
    await vi.waitFor(() => expect(f.fake.connections[0]!.state).toBe("ended"));
  });
});

describe("refresh", () => {
  it("waits for the calls in flight, and holds new ones until it is done", async () => {
    const f = await connected();
    let finish!: () => void;
    const flight = f.connection.withCredential((credential) => new Promise<string>((resolve) => { finish = () => resolve(credential); }));
    later(DAY);
    expect(await use(f.connection)).toBe(f.first);
    expect(f.fake.calls.some((call) => call.path === "/refresh")).toBe(false);
    finish();
    expect(await flight).toBe(f.first);

    let release!: () => void;
    f.fake.state.gate = new Promise<void>((resolve) => { release = resolve; });
    const seen: string[] = [];
    const waiting = [1, 2].map(() => f.connection.withCredential(async (credential) => { seen.push(credential); }));
    await vi.waitFor(() => expect(f.fake.calls.at(-1)?.path).toBe("/refresh"));
    expect(seen).toEqual([]);
    release();
    await Promise.all(waiting);
    expect(seen).toEqual([onDisk().credential, onDisk().credential]);
    expect(seen).not.toContain(f.first);
  });

  it("aborts a call in flight on a disconnect, and frees the connection when a call throws", async () => {
    const f = await connected();
    await expect(f.connection.withCredential(async () => { throw new Error("upload"); })).rejects.toThrow("upload");
    later(DAY);
    expect(await use(f.connection)).not.toBe(f.first);
    const flight = f.connection.withCredential((_credential, signal) => new Promise<string>((resolve) => signal.addEventListener("abort", () => resolve("stopped"))));
    await f.connection.disconnect();
    expect(await flight).toBe("stopped");
  });

  it("takes only the service's own word as an answer", async () => {
    const f = await connected();
    later(DAY);
    f.fake.state.answer = () => Response.json({});
    expect(await use(f.connection)).toBeNull();
    expect(onDisk()).toMatchObject({ credential: f.first });
    expect(await f.connection.disconnect()).toEqual({ revoked: false });
  });

  it("replaces a day-old credential once for callers at the same time, and saves the new one", async () => {
    const f = await connected();
    later(DAY);
    const got = await Promise.all([use(f.connection), use(f.connection), use(f.connection)]);
    expect(new Set(got).size).toBe(1);
    expect(got[0]).toMatch(ESTATE_CREDENTIAL);
    expect(got[0]).not.toBe(f.first);
    expect(f.fake.calls.filter((call) => call.path === "/refresh")).toHaveLength(1);
    expect(onDisk()).toMatchObject({ credential: got[0], refreshedAt: Date.now() });
    expect(readFileSync(file, "utf8")).not.toContain(f.first);
    expect(await use(f.open())).toBe(got[0]);
  });

  it("asks for the same refresh again after a lost answer, also after a restart, and gives no credential until then", async () => {
    const f = await connected();
    later(DAY);
    f.fake.state.loseAnswerTo = "POST /refresh";
    expect(await use(f.connection)).toBeNull();
    const { next } = onDisk();
    expect(onDisk()).toMatchObject({ credential: f.first });
    expect(next).toMatch(ESTATE_CREDENTIAL);
    expect(f.connection.status("s1").state).toBe("connected");

    const restarted = f.open();
    expect(await use(restarted)).toBeNull();
    f.fake.state.loseAnswerTo = null;
    expect(await use(restarted)).toBe(next);
    expect(f.fake.connections[0]!.state).toBe("approved");
    expect(onDisk()).toMatchObject({ credential: next });
    expect(onDisk()).not.toHaveProperty("next");
  });

  it("finishes a refresh that never reached the service", async () => {
    const f = await connected();
    later(DAY);
    f.fake.state.down = true;
    expect(await use(f.connection)).toBeNull();
    const { next } = onDisk();
    f.fake.state.down = false;
    expect(await use(f.connection)).toBe(next);
    expect(f.fake.connections[0]!.state).toBe("approved");
  });

  it("ends the connection when an old credential comes back", async () => {
    const f = await connected();
    later(DAY);
    await use(f.connection);
    const thief = createEstateService(FAKE_ESTATES, f.fake.fetch);
    expect(await thief.refresh(f.first, newEstateCredential(), new AbortController().signal)).toBe("reused");
    later(DAY);
    expect(await use(f.connection)).toBeNull();
    expect(f.connection.status("s1")).toEqual({ state: "ended", reason: "revoked" });
    expect(onDisk()).toEqual({ version: 1, ended: "revoked" });
  });

  it("ends here when its own credential is the replaced one", async () => {
    const f = await connected();
    const thief = createEstateService(FAKE_ESTATES, f.fake.fetch);
    expect(await thief.refresh(f.first, newEstateCredential(), new AbortController().signal)).toBe("refreshed");
    later(DAY);
    expect(await use(f.connection)).toBeNull();
    expect(f.connection.status("s1")).toEqual({ state: "ended", reason: "reused" });
    expect(f.fake.connections[0]!.state).toBe("ended");
    expect(f.open().status("s1")).toEqual({ state: "ended", reason: "reused" });
  });

  it("does not take a 401 without the service's own word as the end", async () => {
    const f = await connected();
    later(DAY);
    f.fake.state.answer = () => new Response("<h1>Sign in to the network</h1>", { status: 401 });
    expect(await use(f.connection)).toBeNull();
    expect(f.connection.status("s1").state).toBe("connected");
    f.fake.state.answer = null;
    expect(await use(f.connection)).toMatch(ESTATE_CREDENTIAL);
  });
});

describe("limits", () => {
  it("ends after 30 days without use, without asking the service", async () => {
    const f = await connected();
    later(30 * DAY - 1);
    expect(f.connection.status("s1").state).toBe("connected");
    later(1);
    f.fake.state.down = true;
    expect(await use(f.connection)).toBeNull();
    expect(f.connection.status("s1")).toEqual({ state: "ended", reason: "idle" });
    expect(onDisk()).toEqual({ version: 1, ended: "idle" });
  });

  it("ends after 180 days however often it is used, and then takes a new approval", async () => {
    const f = await connected();
    for (let day = 1; day < 180; day += 1) {
      later(DAY);
      expect(await use(f.connection), `day ${day}`).toMatch(ESTATE_CREDENTIAL);
    }
    expect(f.connection.status("s1")).toMatchObject({ endsAt: START + 5_000 + 180 * DAY });
    later(DAY);
    expect(await use(f.connection)).toBeNull();
    expect(f.connection.status("s1")).toEqual({ state: "ended", reason: "max_age" });
    await f.connection.start(f.starter);
    f.fake.decide("approved");
    await pass(5_000);
    expect(f.connection.status("s1").state).toBe("connected");
  });

  it("refreshes at once when the clock is set back, and counts from the new time", async () => {
    const f = await connected();
    later(-10 * DAY);
    const now = Date.now();
    const second = await use(f.connection);
    expect(second).not.toBe(f.first);
    expect(onDisk()).toMatchObject({ credential: second, refreshedAt: now, approvedAt: now });
    expect(await use(f.connection)).toBe(second);
    later(30 * DAY);
    expect(f.connection.status("s1")).toEqual({ state: "ended", reason: "idle" });
  });

  it("holds after a restart too", async () => {
    const f = await connected();
    later(31 * DAY);
    expect(f.open().status("s1")).toEqual({ state: "ended", reason: "idle" });
    expect(readFileSync(file, "utf8")).not.toContain("seira_ec_");
  });
});

describe("disconnect", () => {
  it("deletes the file, ends the connection at the service, and stays gone after a restart", async () => {
    const f = await connected();
    writeFileSync(`${file}.999999999.05a7b3e0-1234-4abc-8def-0123456789ab.tmp`, f.first);
    expect(await f.connection.disconnect()).toEqual({ revoked: true });
    expect(readdirSync(dir)).toEqual([]);
    expect(f.fake.connections[0]!.state).toBe("ended");
    expect(await use(f.connection)).toBeNull();
    expect(f.open().status("s1")).toEqual({ state: "none" });
  });

  it("forgets the credential even when the service cannot hear it, and says so", async () => {
    const f = await connected();
    f.fake.state.down = true;
    expect(await f.connection.disconnect()).toEqual({ revoked: false });
    expect(existsSync(file)).toBe(false);
    expect(f.connection.status("s1")).toEqual({ state: "none" });
  });

  it("wins over a start, a poll and a refresh whose answers come late", async () => {
    const hold = (f: ReturnType<typeof setup>) => {
      let release!: () => void;
      f.fake.state.gate = new Promise<void>((resolve) => { release = resolve; });
      return () => { f.fake.state.gate = null; release(); };
    };
    const starting = setup();
    let release = hold(starting);
    const start = starting.connection.start(starting.starter);
    await starting.connection.disconnect();
    release();
    expect(await start).toEqual({ refused: "replaced" });

    const polling = setup();
    await polling.connection.start(polling.starter);
    polling.fake.decide("approved");
    release = hold(polling);
    await pass(5_000);
    expect(polling.fake.calls.at(-1)?.answer).toContain("approved");
    let gone = polling.connection.disconnect();
    release();
    expect(await gone).toEqual({ revoked: true });
    await pass(60_000);
    expect(polling.connection.status("s1")).toEqual({ state: "none" });
    expect(polling.fake.connections[0]!.state).toBe("ended");
    expect(existsSync(file)).toBe(false);

    const refreshing = await connected();
    later(DAY);
    release = hold(refreshing);
    const refresh = use(refreshing.connection);
    await vi.waitFor(() => expect(refreshing.fake.calls.at(-1)?.path).toBe("/refresh"));
    gone = refreshing.connection.disconnect();
    release();
    expect(await refresh).toBeNull();
    // The service had replaced the credential already: its old one ends the connection all the same.
    expect(await gone).toEqual({ revoked: true });
    expect(refreshing.fake.connections[0]!.state).toBe("ended");
    expect(refreshing.connection.status("s1")).toEqual({ state: "none" });
    expect(existsSync(file)).toBe(false);
  });
});

describe("where the credential goes", () => {
  it("reads the address from the environment, else the built-in service: an https origin, or loopback http", () => {
    const origin = (value?: string) => estateServiceOrigin({ SEIRA_ESTATES_SERVICE_URL: value });
    expect(origin("https://estates.example.test/")).toBe("https://estates.example.test");
    expect(origin("http://127.0.0.1:8080")).toBe("http://127.0.0.1:8080");
    expect(origin(undefined)).toBe(ESTATE_SERVICE_DEFAULT);
    expect(origin(" ")).toBe(ESTATE_SERVICE_DEFAULT);
    expect(origin("off")).toBeNull();
    for (const bad of ["http://estates.example.test", "https://user:pass@estates.example.test", "https://estates.example.test/path", "https://estates.example.test?x=1", "ftp://estates.example.test"]) {
      expect(origin(bad), bad).toBeNull();
    }
  });

  it("never presents a credential to another service than the one that approved it", async () => {
    const f = await connected();
    const calls = f.fake.calls.length;
    const moved = f.open("https://other.example.test");
    later(DAY);
    expect(moved.status("s1")).toEqual({ state: "none" });
    expect(await use(moved)).toBeNull();
    expect(await moved.disconnect()).toEqual({ revoked: false });
    expect(f.fake.calls).toHaveLength(calls);
    expect(existsSync(file)).toBe(false);
  });

  it("follows no redirect and reads no endless answer", async () => {
    vi.useRealTimers();
    const seen: string[] = [];
    let mode: "redirect" | "large" = "redirect";
    const server = createServer((req, res) => {
      seen.push(req.url ?? "");
      if (req.url === "/stolen") return void res.end("{}");
      if (mode === "redirect") return void res.writeHead(307, { location: "/stolen" }).end();
      res.writeHead(200, { "content-type": "application/json" });
      const more = () => { while (!res.destroyed && res.write(" ".repeat(8_192))); };
      res.on("drain", more);
      more();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const service = createEstateService(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
      const { signal } = new AbortController();
      expect(await service.refresh(newEstateCredential(), newEstateCredential(), signal)).toBe("unreachable");
      expect(seen).toEqual(["/v1/estate-connection/refresh"]);
      mode = "large";
      expect(await service.poll(newEstateCredential(), signal)).toBe("unreachable");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("is in no status, log line or answer of the service, and is masked where text is redacted", async () => {
    const f = await connected();
    later(DAY);
    const second = (await use(f.connection))!;
    const told = JSON.stringify([f.connection.status("s1"), await f.connection.disconnect(), f.lines, f.fake.calls.map((call) => call.answer)]);
    for (const secret of [f.first, second]) {
      expect(told).not.toContain(secret);
      expect(redactSecretsInText(`cat says ${secret}`)).not.toContain(secret);
    }
    expect(f.lines).toEqual(["estates: connected", "estates: disconnected"]);
  });

  it("starts from nothing when the file is damaged", async () => {
    writeFileSync(file, "{\"version\":1,\"credential\":", { mode: 0o600 });
    chmodSync(file, 0o600);
    expect(setup().connection.status("s1")).toEqual({ state: "none" });
  });
});
