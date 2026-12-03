import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { expect, it } from "vitest";

import { json, readBody } from "../harness/http.ts";
import { createCloudConnectionRoutes, type CloudConnectionRouteDeps } from "./cloud-connections.ts";

it("keeps 502 through Cloudflare for an internal error, so Cloudflare still hides its words", async () => {
  const routes = createCloudConnectionRoutes({
    cloudHome: true,
    adoptOwn: async () => { throw new Error("connect ECONNREFUSED 10.0.0.7:8443 at /srv/seira/data/composio.json"); },
  } as unknown as CloudConnectionRouteDeps);
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ apiKey: "key", userId: "person" }))]), {
    headers: { "content-type": "application/json", "cf-ray": "0000000000000000-AAA" },
  }) as unknown as IncomingMessage;
  const sent: { status?: number } = {};
  const res = { req, setHeader() {}, writeHead(code: number) { sent.status = code; return this; }, end() {} } as unknown as ServerResponse;
  const path = "/api/cloud-connections/connected-apps";
  await routes({ req, res, url: new URL(`http://localhost${path}`), path, method: "POST", auth: {} as never, json, readBody });
  expect(sent.status).toBe(502);
});
