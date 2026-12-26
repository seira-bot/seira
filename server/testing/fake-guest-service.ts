import { once } from "node:events";
import type { IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";

import { GUEST_CHANNEL_PATH, GUEST_CHANNEL_PROTOCOL, type FromService, type ToService } from "../documents/guest-channel.ts";

type Of<T extends ToService["type"]> = Extract<ToService, { type: T }>;

/** A stand-in for the service that hosts the page where guests edit. It takes one credential and records all it gets. */
export async function startFakeGuestService(credential: string) {
  const got: ToService[] = [], raw: string[] = [], dials: IncomingHttpHeaders[] = [];
  let socket: WebSocket | null = null, confirms = true, refuses = false, pongs = true, pinged = 0;
  const server = new WebSocketServer({
    autoPong: false, port: 0, host: "127.0.0.1", path: GUEST_CHANNEL_PATH, handleProtocols: (offered) => (offered.has(GUEST_CHANNEL_PROTOCOL) ? GUEST_CHANNEL_PROTOCOL : false),
    verifyClient: ({ req }: { req: { headers: IncomingHttpHeaders } }) => {
      dials.push(req.headers);
      return !refuses && req.headers.authorization === `Bearer ${credential}`;
    },
  });
  await once(server, "listening");
  server.on("connection", (mine) => {
    socket = mine;
    mine.on("ping", (data) => { pinged += 1; if (pongs) mine.pong(data); });
    mine.on("message", (data) => {
      const message = JSON.parse(String(data)) as ToService;
      raw.push(String(data));
      got.push(message);
      if (message.type === "close" && confirms) mine.send(JSON.stringify({ type: "closed", session: message.session }));
    });
    mine.on("close", () => { if (socket === mine) socket = null; });
  });
  const of = <T extends ToService["type"]>(type: T) => got.filter((one): one is Of<T> => one.type === type);
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    got, raw, dials, of,
    pings: () => pinged,
    isConnected: () => socket !== null,
    send(message: FromService | object | string | Buffer): void {
      socket!.send(typeof message === "string" || Buffer.isBuffer(message) ? message : JSON.stringify(message));
    },
    /** Ends the connection with no goodbye. */
    drop: () => socket?.terminate(),
    /** Keeps the connection and reads nothing more from it, so it answers no ping. */
    pause: () => socket?.pause(),
    /** Whether pings are answered, as they are at first. */
    answer: (value: boolean) => { pongs = value; },
    /** Answers a ping late. */
    pong: () => socket!.pong(),
    /** Whether `close` is confirmed, as it is at first. */
    confirm: (value: boolean) => { confirms = value; },
    /** Whether new connections are turned away. */
    refuse: (value: boolean) => { refuses = value; },
    async stop(): Promise<void> {
      for (const client of server.clients) client.terminate();
      server.close();
      await once(server, "close");
    },
  };
}
export type FakeGuestService = Awaited<ReturnType<typeof startFakeGuestService>>;
