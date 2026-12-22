// A stand-in for the Estates service, in memory: as one fetch, or on a loopback port.
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export const FAKE_ESTATES = "https://estates.example.test";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

interface Connection { state: "pending" | "approved" | "denied" | "expired" | "ended"; current: string; replaced: Map<string, string>; userCode: string }

export function fakeEstateService(options: { expiresIn?: number; interval?: number; verificationUrl?: string } = {}) {
  const connections: Connection[] = [];
  const calls: Array<{ method: string; path: string; bearer: string; body: string; answer: string }> = [];
  let origin = FAKE_ESTATES;
  const state = {
    down: false,
    slowDown: false,
    /** The service does the work, then its answer to this call is lost. */
    loseAnswerTo: null as string | null,
    /** Replaces the whole answer. */
    answer: null as (() => Response) | null,
    /** Holds each answer until it resolves. */
    gate: null as Promise<void> | null,
  };

  const handle = (method: string, path: string, bearer: string, body: string): Response => {
    const digest = sha256(bearer);
    if (method === "POST" && path === "") {
      const userCode = `ABCD-${String(1000 + connections.length)}`;
      connections.push({ state: "pending", current: digest, replaced: new Map(), userCode });
      return Response.json({ userCode, verificationUrl: options.verificationUrl ?? `${origin}/connect`, expiresIn: options.expiresIn ?? 600, interval: options.interval ?? 5 }, { status: 201 });
    }
    const connection = connections.find((one) => one.current === digest || one.replaced.has(digest));
    if (!connection || connection.state === "ended") return Response.json({ error: "ended" }, { status: 401 });
    if (connection.current !== digest) {
      const sameRefresh = path === "/refresh" && connection.replaced.get(digest) === connection.current
        && (JSON.parse(body) as { nextSha256: string }).nextSha256 === connection.current;
      if (sameRefresh) return Response.json({ status: "refreshed" });
      connection.state = "ended";
      return Response.json({ error: "reused" }, { status: 401 });
    }
    if (method === "DELETE") {
      connection.state = "ended";
      return Response.json({ status: "ended" });
    }
    if (method === "GET") return Response.json({ status: state.slowDown && connection.state === "pending" ? "slow_down" : connection.state });
    const { nextSha256 } = JSON.parse(body) as { nextSha256: string };
    connection.replaced.set(digest, nextSha256);
    connection.current = nextSha256;
    return Response.json({ status: "refreshed" });
  };

  const answer = async (method: string, pathname: string, bearer: string, body: string): Promise<Response> => {
    if (state.down) throw new TypeError("fetch failed");
    const path = pathname.replace("/v1/estate-connection", "");
    const response = state.answer?.() ?? handle(method, path, bearer, body);
    calls.push({ method, path, bearer, body, answer: await response.clone().text() });
    await state.gate;
    if (state.loseAnswerTo === `${method} ${path}`) throw new TypeError("fetch failed");
    return response;
  };

  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const aborted = new Promise<never>((_resolve, reject) => {
      const stop = () => reject(new DOMException("aborted", "AbortError"));
      if (request.signal.aborted) stop();
      else request.signal.addEventListener("abort", stop, { once: true });
    });
    const bearer = (request.headers.get("authorization") ?? "").replace("Bearer ", "");
    return Promise.race([request.text().then((body) => answer(request.method, new URL(request.url).pathname, bearer, body)), aborted]);
  };

  return {
    fetch, state, calls, connections,
    decide: (to: "approved" | "denied" | "expired") => { connections.at(-1)!.state = to; },
    /** Every credential a caller has presented. */
    credentials: () => [...new Set(calls.map((call) => call.bearer))],
    async listen(): Promise<{ origin: string; close(): Promise<void> }> {
      const server = createServer(async (req, res) => {
        let body = "";
        for await (const chunk of req) body += String(chunk);
        const reply = await answer(req.method ?? "GET", req.url ?? "/", (req.headers.authorization ?? "").replace("Bearer ", ""), body)
          .catch(() => null);
        if (!reply) return void res.destroy();
        res.writeHead(reply.status, Object.fromEntries(reply.headers));
        res.end(await reply.text());
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      return {
        origin,
        close: async () => {
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        },
      };
    },
  };
}
