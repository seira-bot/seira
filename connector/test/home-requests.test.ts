import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createConnection, createServer as createTcpServer, type AddressInfo } from "node:net";
import type { Duplex } from "node:stream";

import { afterEach, describe, expect, it } from "vitest";

import type { AuditEvent } from "../src/audit.ts";
import { parseHead, RequestGate, serveRequest } from "../src/home-requests.ts";
import { MuxSession, type MuxStream } from "../src/mux.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** The Admin's side and the connector's, joined in memory: each frame one sends, the other receives. */
function joined(incoming: (stream: MuxStream, accept: () => void) => void) {
  const failures: string[] = [];
  let admin!: MuxSession;
  let box!: MuxSession;
  const to = (peer: () => MuxSession) => ({ send: (frame: Uint8Array) => queueMicrotask(() => peer().receive(frame)), bufferedAmount: 0, onceDrained: (listener: () => void) => queueMicrotask(listener) });
  admin = new MuxSession("phone", to(() => box), { failed: (reason) => failures.push(`admin: ${reason}`) });
  box = new MuxSession("computer", to(() => admin), { incoming, failed: (reason) => failures.push(`box: ${reason}`) });
  return { admin, box, failures };
}

const read = (stream: Duplex) => new Promise<string>((resolve) => {
  const chunks: Buffer[] = [];
  stream.on("data", (chunk: Buffer) => chunks.push(chunk));
  stream.on("end", () => resolve(Buffer.concat(chunks).toString("latin1")));
  stream.on("close", () => resolve(Buffer.concat(chunks).toString("latin1")));
});

async function home() {
  const requests: string[] = [];
  const counts = { opened: 0, closed: 0 };
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    req.resume();
    req.on("end", () => res.writeHead(200, { "content-type": "text/plain", connection: "close" }).end("ok"));
  });
  server.on("connection", (socket) => {
    counts.opened += 1;
    socket.on("close", () => { counts.closed += 1; });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  const port = (server.address() as AddressInfo).port;
  const connectHome = () => new Promise<Duplex>((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });
  return { requests, connectHome, counts };
}

describe("the Admin's requests to the home", () => {
  it("takes one HTTP/1.1 request a stream, with a plain body, and nothing that changes the protocol", () => {
    expect(parseHead("GET /api/cloud/health HTTP/1.1\r\nhost: a.example")).toEqual({ ok: true, head: { method: "GET", target: "/api/cloud/health", length: 0 } });
    expect(parseHead("POST /api/cloud/pairing HTTP/1.1\r\nContent-Length: 42")).toEqual({ ok: true, head: { method: "POST", target: "/api/cloud/pairing", length: 42 } });
    for (const head of [
      "CONNECT example.com:443 HTTP/1.1", "GET http://elsewhere.example/ HTTP/1.1", "GET / HTTP/1.0", "GET /\tx HTTP/1.1",
      "GET / HTTP/1.1\r\nUpgrade: websocket", "POST / HTTP/1.1\r\nTransfer-Encoding: chunked", "POST / HTTP/1.1\r\nContent-Length: -1", "GET / HTTP/1.1\r\nno colon",
    ]) expect(parseHead(head).ok, head).toBe(false);
  });

  it("passes the first request through and refuses a second one on the same stream", async () => {
    const heads: string[] = [];
    const bodies: (string | null)[] = [];
    const gate = new RequestGate((head) => heads.push(`${head.method} ${head.target}`), (body) => bodies.push(body), () => true);
    const out: Buffer[] = [];
    gate.on("data", (chunk: Buffer) => out.push(chunk));
    const failed = new Promise<Error>((resolve) => gate.on("error", resolve));
    gate.write("POST /api/cloud/pairing HTTP/1.1\r\ncontent-length: 2\r\n\r\n{}");
    gate.write("GET /api/bots HTTP/1.1\r\n\r\n");
    expect((await failed).message).toBe("a second request on one stream");
    expect(heads).toEqual(["POST /api/cloud/pairing"]);
    expect(bodies).toEqual(["{}"]);
    expect(Buffer.concat(out).toString()).toBe("POST /api/cloud/pairing HTTP/1.1\r\ncontent-length: 2\r\n\r\n{}");
  });

  it("over the channel: the home answers the first request, a pipelined second never reaches it, and both ends hold the profile", async () => {
    const { requests, connectHome, counts } = await home();
    const audits: AuditEvent[] = [];
    const { admin, failures } = joined((stream, accept) => serveRequest(stream, accept, { connectHome, record: (event) => { audits.push(event); return true; } }));
    const one = admin.openStream();
    const answer = read(one);
    one.write("GET /api/cloud/health?token=secret HTTP/1.1\r\nhost: home.example\r\n\r\nGET /api/bots HTTP/1.1\r\nhost: home.example\r\n\r\n");
    const text = await answer;
    expect(text).toBe("HTTP/1.1 400 Bad Request\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
    expect(requests).toEqual([]);
    // The home's connection, asked for when the first head arrived, is dropped once the stream was refused.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(counts.opened).toBe(counts.closed);
    const two = admin.openStream();
    const second = read(two);
    two.end("GET /api/cloud/health?token=secret HTTP/1.1\r\nhost: home.example\r\n\r\n");
    expect(await second).toMatch(/^HTTP\/1\.1 200 OK\r\n[\s\S]*\r\n\r\n[\s\S]*ok/);
    expect(requests).toEqual(["GET /api/cloud/health?token=secret"]);
    expect(audits).toEqual([
      { event: "request", by: "admin", method: "GET", path: "/api/cloud/health", status: 400 },
      { event: "request", by: "admin", method: "GET", path: "/api/cloud/health", status: 200 },
    ]);
    expect(JSON.stringify(audits)).not.toContain("secret");
    expect(failures).toEqual([]);
  });

  describe("a pairing request", () => {
    const pairing = (body: string, length = Buffer.byteLength(body)) => `POST /api/cloud/pairing HTTP/1.1\r\nhost: home.example\r\ncontent-length: ${length}\r\n\r\n${body}`;
    const MEMBER = { label: "Ana's laptop", member: { email: "ana@example.test", role: "admin" } };
    const PAIRING_LINE: AuditEvent = { event: "pairing", by: "admin", method: "POST", path: "/api/cloud/pairing", member: { email: "ana@example.test", role: "admin", device: "Ana's laptop" } };

    it("refuses a pairing too large to record", async () => {
      const { requests, connectHome, counts } = await home();
      const audits: AuditEvent[] = [];
      let connects = 0;
      const { admin, failures } = joined((stream, accept) => serveRequest(stream, accept, {
        connectHome: () => { connects += 1; return connectHome(); }, record: (event) => { audits.push(event); return true; },
      }));
      const stream = admin.openStream();
      const answer = read(stream);
      const big = JSON.stringify({ ...MEMBER, padding: "x".repeat(70 * 1024) });
      stream.write(pairing(big));
      expect(await answer).toBe("HTTP/1.1 413 Payload Too Large\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
      expect(connects).toBe(0);
      expect(counts.opened).toBe(0);
      expect(requests).toEqual([]);
      expect(audits).toEqual([{ event: "request", by: "admin", method: "POST", path: "/api/cloud/pairing", status: 413 }]);
      expect(failures).toEqual([]);
    });

    it("records a pairing at the limit", async () => {
      const { requests, connectHome } = await home();
      const audits: AuditEvent[] = [];
      const { admin, failures } = joined((stream, accept) => serveRequest(stream, accept, { connectHome, record: (event) => { audits.push(event); return true; } }));
      const base = JSON.stringify({ ...MEMBER, padding: "" });
      const body = JSON.stringify({ ...MEMBER, padding: "x".repeat(64 * 1024 - Buffer.byteLength(base)) });
      expect(Buffer.byteLength(body)).toBe(64 * 1024);
      const stream = admin.openStream();
      const answer = read(stream);
      stream.end(pairing(body));
      expect(await answer).toMatch(/^HTTP\/1\.1 200 OK/);
      expect(requests).toEqual(["POST /api/cloud/pairing"]);
      expect(audits).toEqual([PAIRING_LINE, { event: "request", by: "admin", method: "POST", path: "/api/cloud/pairing", status: 200, member: { email: "ana@example.test", role: "admin", device: "Ana's laptop" } }]);
      expect(failures).toEqual([]);
    });

    it("refuses a pairing when the audit log cannot be written", async () => {
      const { requests, connectHome, counts } = await home();
      let connects = 0;
      const { admin, failures } = joined((stream, accept) => serveRequest(stream, accept, {
        connectHome: () => { connects += 1; return connectHome(); }, record: (event) => event.event !== "pairing",
      }));
      const stream = admin.openStream();
      const answer = read(stream);
      stream.end(pairing(JSON.stringify(MEMBER)));
      expect(await answer).toBe("HTTP/1.1 503 Service Unavailable\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
      expect(connects).toBe(0);
      expect(counts.opened).toBe(0);
      expect(requests).toEqual([]);
      expect(failures).toEqual([]);
    });

    it("writes the pairing line before the home receives a byte", async () => {
      const audits: AuditEvent[] = [];
      const seen: AuditEvent[][] = [];
      const sockets = new Set<Duplex>();
      const server = createTcpServer((socket) => {
        sockets.add(socket);
        socket.once("data", () => seen.push([...audits]));
        socket.on("data", () => socket.end("HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      cleanups.push(() => new Promise<void>((resolve) => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }));
      const port = (server.address() as AddressInfo).port;
      const connectHome = () => new Promise<Duplex>((resolve, reject) => {
        const socket = createConnection({ host: "127.0.0.1", port });
        socket.once("connect", () => resolve(socket));
        socket.once("error", reject);
      });
      const { admin } = joined((stream, accept) => serveRequest(stream, accept, { connectHome, record: (event) => { audits.push(event); return true; } }));
      const stream = admin.openStream();
      const answer = read(stream);
      stream.end(pairing(JSON.stringify(MEMBER)));
      await answer;
      expect(seen).toEqual([[PAIRING_LINE]]);
    });

    it("never forwards a pairing that ends before its body", async () => {
      const { requests, connectHome, counts } = await home();
      let connects = 0;
      const { admin, failures } = joined((stream, accept) => serveRequest(stream, accept, {
        connectHome: () => { connects += 1; return connectHome(); }, record: () => true,
      }));
      const body = JSON.stringify(MEMBER);
      const stream = admin.openStream();
      const answer = read(stream);
      stream.end(pairing(body.slice(0, body.length / 2), Buffer.byteLength(body)));
      expect(await answer).toBe("HTTP/1.1 400 Bad Request\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
      expect(connects).toBe(0);
      expect(counts.opened).toBe(0);
      expect(requests).toEqual([]);
      expect(failures).toEqual([]);
    });

    it("refuses a path the home would read as the pairing route", async () => {
      for (const target of ["/api/cloud/x/../pairing", "/api/cloud/x/%2e%2E/pairing", "/api/cloud/./pairing", "/api\\cloud\\pairing", "//home.example/api/cloud/pairing", "/api/cloud/pairing#x"]) {
        const { requests, connectHome, counts } = await home();
        const audits: AuditEvent[] = [];
        let connects = 0;
        const { admin, failures } = joined((stream, accept) => serveRequest(stream, accept, {
          connectHome: () => { connects += 1; return connectHome(); }, record: (event) => { audits.push(event); return true; },
        }));
        const body = JSON.stringify(MEMBER);
        const stream = admin.openStream();
        const answer = read(stream);
        stream.end(`POST ${target} HTTP/1.1\r\nhost: home.example\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
        expect(await answer, target).toBe("HTTP/1.1 400 Bad Request\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
        expect(connects, target).toBe(0);
        expect(counts.opened, target).toBe(0);
        expect(requests, target).toEqual([]);
        expect(audits, target).toEqual([{ event: "request", by: "admin", method: "POST", path: target.split("?")[0], status: 400 }]);
        expect(failures, target).toEqual([]);
      }
    });

    it("records a body that arrives in many small pieces, whole", () => {
      const bodies: (string | null)[] = [];
      const gate = new RequestGate(() => {}, (body) => bodies.push(body), () => true);
      gate.resume();
      const body = JSON.stringify({ ...MEMBER, padding: "y".repeat(5000) });
      gate.write(pairing("", Buffer.byteLength(body)));
      for (let at = 0; at < body.length; at += 700) gate.write(body.slice(at, at + 700));
      expect(bodies).toEqual([body]);
    });
  });

  it("refuses a stream the connector opened: only the Admin opens streams", () => {
    const { box } = joined(() => {});
    expect(() => box.openStream()).toThrow("yamux: computer_open");
  });

  it("is the phone relay's yamux profile, byte for byte", () => {
    const relay = readFileSync(new URL("../../companion/src/e2e/yamux.ts", import.meta.url), "utf8");
    expect(readFileSync(new URL("../src/yamux.ts", import.meta.url), "utf8")).toBe(relay);
  });
});
