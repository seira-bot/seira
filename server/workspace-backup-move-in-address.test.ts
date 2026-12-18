import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import {
  MOVE_IN_ADDRESS_REFUSALS, MoveInAddressError, checkMoveInUrl, moveInFetch, moveInLookup, moveInRedirectRefusal,
  moveInSourceOrigin, moveInUrlRefusal, type MoveInAddressRule,
} from "./workspace-backup-move-in-address.ts";

const PUBLIC_V4 = "93.184.216.34";
const PUBLIC_V6 = "2606:2800:220:1:248:1893:25c8:1946";
const answer = (...addresses: string[]) => async () => addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
const ruleOf = (run: () => Promise<unknown>) => run().then(() => "allowed", (error: unknown) => (error instanceof MoveInAddressError ? error.rule : `other: ${String(error)}`));

describe("the text rules of a move-in source address", () => {
  it("accepts a public https address, with or without a port, and keeps only its origin", () => {
    expect(moveInUrlRefusal("https://old.example", false)).toBeNull();
    expect(moveInUrlRefusal(`https://${PUBLIC_V4}:8443/`, false)).toBeNull();
    expect(moveInUrlRefusal(`https://[${PUBLIC_V6}]`, false)).toBeNull();
    expect(moveInSourceOrigin("  https://Old.Example:443/settings?x=1#y ", false)).toEqual({ origin: "https://old.example" });
    expect(moveInSourceOrigin("https://old.example:8443/", false)).toEqual({ origin: "https://old.example:8443" });
  });

  it.each<[string, string, MoveInAddressRule]>([
    ["no address", "", "unreadable"],
    ["a bare word", "old-server", "unreadable"],
    ["a file path", "file:///etc/passwd", "unreadable"],
    ["a script", "javascript:alert(1)", "unreadable"],
    ["an out-of-range port", "https://old.example:65536", "unreadable"],
    ["plain http", "http://old.example", "not-https"],
    ["plain http to a public address", `http://${PUBLIC_V4}`, "not-https"],
    ["plain http to a private address", "http://10.0.0.1", "not-https"],
    ["plain http on port 443", "http://old.example:443", "not-https"],
    ["ftp", "ftp://old.example", "not-https"],
    ["websocket", "wss://old.example", "not-https"],
    ["a user name and password", "https://user:pw@old.example", "credentials"],
    ["a user name only", "https://user@old.example", "credentials"],
    ["an empty password", "https://user:@old.example", "credentials"],
    ["private IPv4 10/8", "https://10.1.2.3", "not-public"],
    ["private IPv4 172.16/12", "https://172.16.0.1", "not-public"],
    ["private IPv4 192.168/16 on an odd port", "https://192.168.0.10:2375", "not-public"],
    ["shared address space", "https://100.64.0.1", "not-public"],
    ["cloud metadata IPv4", "https://169.254.169.254", "not-public"],
    ["Alibaba metadata address", "https://100.100.100.200", "not-public"],
    ["loopback IPv4", "https://127.0.0.1", "not-public"],
    ["loopback IPv4 on port 22", "https://127.0.0.1:22", "not-public"],
    ["loopback IPv4 short form", "https://127.1", "not-public"],
    ["loopback IPv4 as one number", "https://2130706433", "not-public"],
    ["loopback IPv4 in hex", "https://0x7f.0.0.1", "not-public"],
    ["loopback IPv4 in octal", "https://0177.0.0.1", "not-public"],
    ["unspecified IPv4", "https://0.0.0.0", "not-public"],
    ["broadcast", "https://255.255.255.255", "not-public"],
    ["multicast", "https://224.0.0.1", "not-public"],
    ["documentation range", "https://203.0.113.5", "not-public"],
    ["loopback IPv6", "https://[::1]", "not-public"],
    ["unspecified IPv6", "https://[::]", "not-public"],
    ["link-local IPv6", "https://[fe80::1]", "not-public"],
    ["unique-local IPv6", "https://[fd00::1]", "not-public"],
    ["AWS metadata IPv6", "https://[fd00:ec2::254]", "not-public"],
    ["IPv4-mapped loopback", "https://[::ffff:127.0.0.1]", "not-public"],
    ["IPv4-mapped private", "https://[::ffff:10.0.0.1]", "not-public"],
    ["IPv4-mapped metadata", "https://[::ffff:169.254.169.254]", "not-public"],
    ["NAT64 of a private address", "https://[64:ff9b::a00:1]", "not-public"],
    ["6to4 of a private address", "https://[2002:a00:1::]", "not-public"],
    ["localhost", "https://localhost", "not-public"],
    ["localhost with a trailing dot", "https://localhost.", "not-public"],
    ["a name under localhost", "https://box.localhost:8443", "not-public"],
  ])("refuses %s", (_label, value, rule) => {
    expect(moveInUrlRefusal(value, false)).toEqual({ rule, text: MOVE_IN_ADDRESS_REFUSALS[rule] });
    expect(moveInSourceOrigin(value, false)).toEqual({ rule, text: MOVE_IN_ADDRESS_REFUSALS[rule] });
  });

  it("gives each rule its own text", () => {
    const texts = Object.values(MOVE_IN_ADDRESS_REFUSALS);
    expect(new Set(texts).size).toBe(texts.length);
  });

  it("allows loopback, and plain http to it, only when a test asks for it", () => {
    expect(moveInUrlRefusal("http://127.0.0.1:8123", true)).toBeNull();
    expect(moveInUrlRefusal("http://localhost:8123", true)).toBeNull();
    expect(moveInUrlRefusal("https://[::1]:8123", true)).toBeNull();
    expect(moveInUrlRefusal("http://127.0.0.1:8123", false)?.rule).toBe("not-https");
    expect(moveInUrlRefusal("http://10.0.0.5", true)?.rule).toBe("not-https");
    expect(moveInUrlRefusal("http://old.example", true)?.rule).toBe("not-https");
    expect(moveInUrlRefusal("https://192.168.0.5", true)?.rule).toBe("not-public");
    expect(moveInUrlRefusal("https://169.254.169.254", true)?.rule).toBe("not-public");
  });
});

describe("the DNS rules of a move-in source address", () => {
  it("accepts a name whose every answer is a public address", async () => {
    await expect(checkMoveInUrl("https://old.example/x", { lookup: answer(PUBLIC_V4, PUBLIC_V6), allowLoopback: false })).resolves.toBeInstanceOf(URL);
  });

  it.each<[string, string[], MoveInAddressRule]>([
    ["private IPv4", ["10.0.0.5"], "resolves-private"],
    ["private IPv6", ["fd12:3456::1"], "resolves-private"],
    ["loopback", ["127.0.0.1"], "resolves-private"],
    ["loopback IPv6", ["::1"], "resolves-private"],
    ["cloud metadata", ["169.254.169.254"], "resolves-private"],
    ["link-local IPv6", ["fe80::1"], "resolves-private"],
    ["IPv4-mapped private", ["::ffff:192.168.1.1"], "resolves-private"],
    ["the unspecified address", ["0.0.0.0"], "resolves-private"],
    ["one private answer among public ones", [PUBLIC_V4, "10.0.0.5"], "resolves-private"],
    ["one private IPv6 answer among public ones", [PUBLIC_V4, PUBLIC_V6, "fd00::1"], "resolves-private"],
    ["an answer that is not an address", ["not-an-ip"], "resolves-private"],
    ["no answer", [], "not-found"],
  ])("refuses a name that resolves to %s", async (_label, addresses, rule) => {
    expect(await ruleOf(() => checkMoveInUrl("https://old.example", { lookup: answer(...addresses), allowLoopback: false }))).toBe(rule);
  });

  it("refuses a name that cannot be resolved", async () => {
    expect(await ruleOf(() => checkMoveInUrl("https://old.example", { lookup: async () => { throw new Error("ENOTFOUND"); }, allowLoopback: false }))).toBe("not-found");
  });

  it("refuses a name for this machine that a test allows when it does not resolve to loopback", async () => {
    expect(await ruleOf(() => checkMoveInUrl("http://localhost:8123", { lookup: answer(PUBLIC_V4), allowLoopback: true }))).toBe("not-https");
    await expect(checkMoveInUrl("http://localhost:8123", { lookup: answer("127.0.0.1"), allowLoopback: true })).resolves.toBeInstanceOf(URL);
  });

  it("checks the answer a new connection is about to dial, so a changed DNS answer is refused", async () => {
    let now = [PUBLIC_V4];
    const lookup = moveInLookup({ lookup: async () => now.map((address) => ({ address, family: 4 })), allowLoopback: false });
    const dial = (all: boolean) => new Promise<unknown>((resolve) => {
      (lookup as unknown as (host: string, options: { all: boolean }, done: (error: Error | null, address: unknown, family?: number) => void) => void)(
        "old.example", { all }, (error, address, family) => resolve({ error: error instanceof MoveInAddressError ? error.rule : error?.message, address, family }));
    });
    expect(await dial(false)).toEqual({ address: PUBLIC_V4, family: 4 });
    expect(await dial(true)).toEqual({ address: [{ address: PUBLIC_V4, family: 4 }] });
    now = ["10.0.0.5"];
    expect(await dial(false)).toMatchObject({ error: "resolves-private" });
    expect(await dial(true)).toMatchObject({ error: "resolves-private" });
  });
});

describe("redirects of a move-in pull", () => {
  it.each<[string, string, MoveInAddressRule | null]>([
    ["a path on the same origin", "/api/workspace-backup/download/b", null],
    ["the same origin written out", "https://old.example/next", null],
    ["another host", "https://evil.example/next", "redirect"],
    ["a sub-domain", "https://a.old.example/next", "redirect"],
    ["another port", "https://old.example:8443/next", "redirect"],
    ["plain http on the same host", "http://old.example/next", "redirect"],
    ["a protocol-relative address", "//evil.example/next", "redirect"],
    ["a private address", "https://10.0.0.1/next", "redirect"],
    ["cloud metadata", "http://169.254.169.254/latest/meta-data/", "redirect"],
    ["a user name on the same origin", "https://user:pw@old.example/next", "credentials"],
    ["a broken address", "https://[::1", "redirect"],
  ])("%s", (_label, location, rule) => {
    expect(moveInRedirectRefusal("https://old.example/api/workspace-backup/download/a", location)?.rule ?? null).toBe(rule);
  });
});

describe("the move-in fetch", () => {
  const servers: Server[] = [];
  afterEach(() => { for (const server of servers.splice(0)) { server.closeAllConnections(); server.close(); } });

  const serve = async (handler: Parameters<typeof createServer>[1]) => {
    const server = createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return (server.address() as AddressInfo).port;
  };

  it("sends nothing to a private address, whether typed or resolved", async () => {
    let hit = 0;
    const port = await serve((_req, res) => { hit += 1; res.end("ok"); });
    const pull = moveInFetch({ lookup: answer("127.0.0.1"), allowLoopback: false });
    for (const url of [`http://127.0.0.1:${port}/`, `https://127.0.0.1:${port}/`, `https://old.example:${port}/`, `http://old.example:${port}/`]) {
      await expect(pull(url), url).rejects.toBeInstanceOf(MoveInAddressError);
    }
    expect(hit).toBe(0);
  });

  it("refuses a DNS answer that changes to loopback between the check and the connection", async () => {
    let hit = 0;
    const port = await serve((_req, res) => { hit += 1; res.end("ok"); });
    let asked = 0;
    const lookup = async () => { asked += 1; return asked === 1 ? [{ address: PUBLIC_V4, family: 4 }] : [{ address: "127.0.0.1", family: 4 }]; };
    expect(await ruleOf(() => moveInFetch({ lookup, allowLoopback: false })(`https://old.example:${port}/`))).toBe("resolves-private");
    expect(asked).toBeGreaterThanOrEqual(2);
    expect(hit).toBe(0);
  });

  it("follows a same-origin redirect of a download and keeps its headers", async () => {
    const seen: (string | undefined)[] = [];
    const port = await serve((req, res) => {
      seen.push(req.headers.authorization);
      if (req.url === "/start") { res.writeHead(302, { location: "/final" }); res.end(); return; }
      res.end(`final ${req.headers.range ?? ""}`);
    });
    const response = await moveInFetch({ allowLoopback: true })(`http://127.0.0.1:${port}/start`, { headers: { authorization: "Bearer grant", range: "bytes=5-" }, redirect: "follow" });
    expect(await response.text()).toBe("final bytes=5-");
    expect(seen).toEqual(["Bearer grant", "Bearer grant"]);
  });

  it.each<[string, (port: number, other: number) => string, MoveInAddressRule]>([
    ["another host name", (port) => `http://localhost:${port}/final`, "redirect"],
    ["another port", (_port, other) => `http://127.0.0.1:${other}/final`, "redirect"],
    ["a private address", () => "http://10.0.0.1/final", "redirect"],
    ["cloud metadata", () => "http://169.254.169.254/latest/meta-data/", "redirect"],
    ["https on the same host", (port) => `https://127.0.0.1:${port}/final`, "redirect"],
    ["a user name", (port) => `http://user:pw@127.0.0.1:${port}/final`, "credentials"],
  ])("refuses a redirect to %s and sends the grant nowhere else", async (_label, target, rule) => {
    let elsewhere = 0;
    const other = await serve((_req, res) => { elsewhere += 1; res.end("other"); });
    let finals = 0;
    let port = 0;
    port = await serve((req, res) => {
      if (req.url === "/final") { finals += 1; res.end("final"); return; }
      res.writeHead(307, { location: target(port, other) }); res.end();
    });
    expect(await ruleOf(() => moveInFetch({ allowLoopback: true })(`http://127.0.0.1:${port}/start`, { headers: { authorization: "Bearer grant" } }))).toBe(rule);
    expect(finals).toBe(0);
    expect(elsewhere).toBe(0);
  });

  it("refuses a redirect loop, a redirect without a target, and a redirect of a request that is not a read", async () => {
    let port = 0;
    port = await serve((req, res) => {
      if (req.url === "/loop") { res.writeHead(302, { location: "/loop" }); res.end(); return; }
      if (req.url === "/empty") { res.writeHead(302); res.end(); return; }
      res.writeHead(307, { location: "/final" }); res.end();
    });
    const pull = moveInFetch({ allowLoopback: true });
    expect(await ruleOf(() => pull(`http://127.0.0.1:${port}/loop`))).toBe("redirect");
    expect(await ruleOf(() => pull(`http://127.0.0.1:${port}/empty`))).toBe("redirect");
    expect(await ruleOf(() => pull(`http://127.0.0.1:${port}/post`, { method: "POST", body: "x" }))).toBe("redirect");
  });

  it("refuses the text rules before any request", async () => {
    let hit = 0;
    const port = await serve((_req, res) => { hit += 1; res.end("ok"); });
    const pull = moveInFetch({ allowLoopback: true });
    expect(await ruleOf(() => pull(`http://user:pw@127.0.0.1:${port}/`))).toBe("credentials");
    expect(await ruleOf(() => pull(`ftp://127.0.0.1:${port}/`))).toBe("not-https");
    expect(hit).toBe(0);
  });
});
