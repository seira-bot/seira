import { describe, expect, it, vi } from "vitest";

import { FAKE_DESKTOP_TOKEN, FAKE_TOKEN_URL, fakePagesService } from "../testing/fake-pages.ts";
import { FAKE_ESTATES } from "../testing/fake-estate-service.ts";
import { createPagesClient, type PagesConnection } from "./client.ts";
import { ESTATE_GRANT_PATH } from "./estate-service.ts";

const files = [{ path: "index.html", data: Buffer.from("<h1>Bake sale</h1>") }];
const CREDENTIAL = `seira_ec_${"c".repeat(43)}`;
const GRANT_URL = `${FAKE_ESTATES}${ESTATE_GRANT_PATH}`;

/** A hosted service behind a self-hosted server's connection: the grant route takes the connection's credential and,
 * like the real one, starts every new page open to its owner only. */
function setup(options: { lend?: boolean; grantStatus?: number; createAs?: string | null } = {}) {
  const service = fakePagesService({ access: ["invited", "link"] });
  const seen: Array<{ url: string; authorization: string | null }> = [];
  const lent = vi.fn();
  const connection: PagesConnection = {
    url: GRANT_URL,
    async withCredential(work) {
      lent();
      return options.lend === false ? null : work(CREDENTIAL, new AbortController().signal);
    },
  };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    seen.push({ url: request.url, authorization: request.headers.get("authorization") });
    if (request.url !== GRANT_URL) return service.fetch(request);
    if (options.grantStatus) return Response.json({ error: "x" }, { status: options.grantStatus });
    if (request.headers.get("authorization") !== `Bearer ${CREDENTIAL}`) return Response.json({ error: "ended" }, { status: 401 });
    const body = JSON.parse(await request.text()) as Record<string, unknown>;
    return service.fetch(FAKE_TOKEN_URL, { method: "POST", headers: { authorization: `Bearer ${FAKE_DESKTOP_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(body.action === "create" && options.createAs !== null ? { access: options.createAs ?? "invited", ...body } : body) });
  };
  return { service, seen, lent, connection, fetch };
}

describe("publishing from a self-hosted server over its Estates connection", () => {
  it("asks for the grant with the connection's credential, and the page starts open to its owner only", async () => {
    const { service, seen, connection, fetch } = setup();
    const client = createPagesClient({ access: () => null, connection: () => connection, selfHosted: true, fetch });
    const beforeUpload = vi.fn();
    const made = await client.publish({ title: "Bake sale", files, beforeUpload });
    expect(made).toMatchObject({ ok: true, access: "invited" });
    expect(seen[0]).toEqual({ url: GRANT_URL, authorization: `Bearer ${CREDENTIAL}` });
    // The upload carries the grant, never the credential.
    expect(seen.slice(1).every((call) => call.authorization !== `Bearer ${CREDENTIAL}`)).toBe(true);
    expect(service.pages.size).toBe(1);
    expect(beforeUpload).toHaveBeenCalledOnce();
  });

  it("uploads nothing when the service would make the new page open to anyone with the link", async () => {
    for (const createAs of ["link", null]) {
      const { service, seen, connection, fetch } = setup({ createAs });
      const client = createPagesClient({ access: () => null, connection: () => connection, selfHosted: true, fetch });
      const beforeUpload = vi.fn();
      expect(await client.publish({ title: "Bake sale", files, beforeUpload })).toMatchObject({ ok: false, reason: "refused" });
      expect(seen).toHaveLength(1);
      expect(service.pages.size).toBe(0);
      expect(beforeUpload).not.toHaveBeenCalled();
    }
  });

  it("publishes nothing without a connection to use, or when the service ended it", async () => {
    for (const options of [{ lend: false }, { grantStatus: 401 }]) {
      const { service, connection, fetch } = setup(options);
      const client = createPagesClient({ access: () => null, connection: () => connection, selfHosted: true, fetch });
      const outcome = await client.publish({ title: "Bake sale", files, beforeUpload: () => {} });
      expect(outcome).toMatchObject({ ok: false, reason: "unavailable" });
      expect(outcome.ok ? "" : outcome.message).toContain("connection to Seira Estates has ended");
      expect(service.pages.size).toBe(0);
    }
  });

  it("says a page published elsewhere can't be changed from here", async () => {
    const { connection, fetch } = setup({ grantStatus: 404 });
    const client = createPagesClient({ access: () => null, connection: () => connection, selfHosted: true, fetch });
    expect(await client.unpublish("p".repeat(26))).toMatchObject({ ok: false, reason: "elsewhere" });
  });

  it("uses a desktop's own sign-in before any connection", async () => {
    const { lent, connection, fetch, seen } = setup();
    const client = createPagesClient({ access: () => ({ kind: "desktop", url: FAKE_TOKEN_URL, token: FAKE_DESKTOP_TOKEN }), connection: () => connection, fetch });
    expect(await client.publish({ title: "Bake sale", files, beforeUpload: () => {} })).toMatchObject({ ok: true });
    expect(lent).not.toHaveBeenCalled();
    expect(seen[0]!.url).toBe(FAKE_TOKEN_URL);
  });
});
