import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RoutineManager, type RoutineManagerOptions } from "./routines.ts";
import { moveInFetch } from "./workspace-backup-move-in-address.ts";
import { cleanOldServerRoutines, readOldServerRoutines, readRecordedOldServerRoutines, recordOldServerRoutines, routinesOnHere } from "./workspace-backup-old-routines.ts";

const EXPORT_ID = "11111111-1111-4111-8111-111111111111";
const servers: Server[] = [];
let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "seira-old-routines-")); });
afterEach(async () => {
  for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
  rmSync(root, { recursive: true, force: true });
});
async function ask(handler: RequestListener, timeoutMs?: number, signal = new AbortController().signal) {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return readOldServerRoutines({ origin, exportId: EXPORT_ID, token: "fixture_token", sha256: "" }, { signal, fetch: moveInFetch({ allowLoopback: true }), timeoutMs });
}
const answers = (body: string, headers: Record<string, string> = {}): RequestListener => (_req, res) => { res.writeHead(200, headers); res.end(body); };

describe("readOldServerRoutines", () => {
  it("reads one number with the export's sign-in", async () => {
    let seen: unknown;
    expect(await ask((req, res) => { seen = [req.method, req.url, req.headers.authorization]; res.end('{"on":4,"names":["Payroll"]}'); })).toEqual({ on: 4 });
    expect(seen).toEqual(["GET", `/api/workspace-backup/move-out/${EXPORT_ID}/routines`, "Bearer fixture_token"]);
    expect(await ask(answers('{"on":0}'))).toEqual({ on: 0 });
  });

  it.each<[string, RequestListener]>([
    ["an old server without the route", (_req, res) => { res.writeHead(403); res.end('{"on":3}'); }],
    ["a broken connection", (_req, res) => { res.destroy(); }],
    ["a redirect to another address", (_req, res) => { res.writeHead(302, { location: "http://10.0.0.1/" }); res.end(); }],
    ["a page", answers("<h1>3</h1>")],
    ["a bare number", answers("3")],
    ["null", answers("null")],
    ["text", answers('{"on":"3"}')],
    ["a fraction", answers('{"on":1.5}')],
    ["a negative number", answers('{"on":-1}')],
    ["a number over the maximum", answers('{"on":1000001}')],
    ["no number", answers("{}")],
    ["an answer over 1 KB", answers(`{"on":3,"x":"${"x".repeat(2000)}"}`)],
    ["a compressed answer", answers('{"on":3}', { "content-encoding": "gzip" })],
  ])("says not checked for %s", async (_label, handler) => {
    expect(await ask(handler)).toEqual({ on: null });
  });

  it("counts a slow name lookup in the time limit", async () => {
    const slow = moveInFetch({ lookup: () => new Promise(() => {}) });
    const source = { origin: "https://old.example", exportId: EXPORT_ID, token: "fixture_token", sha256: "" };
    expect(await readOldServerRoutines(source, { signal: new AbortController().signal, fetch: slow, timeoutMs: 50 })).toEqual({ on: null });
  });

  it("gives up on a silent server, and at once when the move stops", async () => {
    expect(await ask(() => {}, 50)).toEqual({ on: null });
    expect(await ask((_req, res) => { res.writeHead(200); res.write("{"); }, 50)).toEqual({ on: null });
    expect(await ask(answers('{"on":3}'), undefined, AbortSignal.abort())).toEqual({ on: null });
  });
});

describe("routinesOnHere", () => {
  const manager = (text: string) => {
    const file = join(root, "routines.json");
    writeFileSync(file, text);
    return new RoutineManager({ file } as RoutineManagerOptions);
  };
  it("counts only the routines that are on", () => {
    const listed = { schedulerState: () => ({ unreadable: false, slowStops: 0 }), listRoutines: () => [{ enabled: true }, { enabled: false }] as ReturnType<RoutineManager["listRoutines"]> };
    expect(routinesOnHere(listed)).toBe(1);
    expect(routinesOnHere(manager('{"version":1,"routines":[],"runs":[]}'))).toBe(0);
  });
  it("cannot tell, instead of none, before the routines load and while their file cannot be read", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(routinesOnHere(null)).toBeNull();
    expect(routinesOnHere(manager('{"version":1,"routines":[null],"runs":[]}'))).toBeNull();
    expect(routinesOnHere(manager("{"))).toBeNull();
    logged.mockRestore();
  });
});

describe("the recorded number", () => {
  it("round-trips, and is absent when the restore was not a move", () => {
    expect(readRecordedOldServerRoutines(root)).toBeUndefined();
    for (const value of [{ on: 0 }, { on: 7 }, { on: null }]) {
      recordOldServerRoutines(root, value);
      expect(readRecordedOldServerRoutines(root)).toEqual(value);
    }
    expect(readFileSync(join(root, "old-server-routines.json"), "utf8")).toBe('{"on":null}');
  });

  it("counts a damaged record as not checked, never as none", () => {
    writeFileSync(join(root, "old-server-routines.json"), "{");
    expect(readRecordedOldServerRoutines(root)).toEqual({ on: null });
    for (const value of [{}, { on: "1" }, 3, "x"]) expect(cleanOldServerRoutines(value)).toEqual({ on: null });
    expect(cleanOldServerRoutines(undefined)).toBeUndefined();
  });
});
