import { describe, expect, it } from "vitest";

import { FAKE_ADMIN, FAKE_DESKTOP_TOKEN, FAKE_TOKEN_URL } from "../testing/fake-pages.ts";
import { FAKE_ESTATES } from "../testing/fake-estate-service.ts";
import { PAGES_ACCESS_PATH } from "./access.ts";
import { createPagesClient, type PagesConnection } from "./client.ts";
import { ESTATE_ACCESS_PATH, ESTATE_GRANT_PATH } from "./estate-service.ts";

const PAGE = "abcdefghij";
const CREDENTIAL = `seira_ec_${"c".repeat(43)}`;
const signal = () => new AbortController().signal;

function service(answer: (body: Record<string, unknown>) => Response) {
  const seen: Array<{ url: string; authorization: string | null; body: Record<string, unknown> }> = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const body = JSON.parse(await request.text()) as Record<string, unknown>;
    seen.push({ url: request.url, authorization: request.headers.get("authorization"), body });
    return answer(body);
  };
  return { seen, fetch };
}

describe("who can open a Seira link now", () => {
  it("asks the desktop sign-in's service with its pages token", async () => {
    const { seen, fetch } = service((body) => Response.json({ pageId: body.pageId, url: "https://x", access: "link", team: null, teams: [], invites: [] }));
    const client = createPagesClient({ access: () => ({ kind: "desktop", url: FAKE_TOKEN_URL, token: FAKE_DESKTOP_TOKEN }), fetch });
    expect(await client.currentAccess(PAGE, signal())).toBe("link");
    expect(seen).toEqual([{ url: `${FAKE_ADMIN}${PAGES_ACCESS_PATH}`, authorization: `Bearer ${FAKE_DESKTOP_TOKEN}`, body: { pageId: PAGE, action: "get" } }]);
  });

  it("asks over a self-hosted server's connection with its credential", async () => {
    const { seen, fetch } = service((body) => Response.json({ pageId: body.pageId, url: "https://x", access: "invited", shareUrl: "https://y" }));
    const connection: PagesConnection = { url: `${FAKE_ESTATES}${ESTATE_GRANT_PATH}`, withCredential: (work) => work(CREDENTIAL, signal()) };
    const client = createPagesClient({ access: () => null, connection: () => connection, selfHosted: true, fetch });
    expect(await client.currentAccess(PAGE, signal())).toBe("invited");
    expect(seen[0]).toMatchObject({ url: `${FAKE_ESTATES}${ESTATE_ACCESS_PATH}`, authorization: `Bearer ${CREDENTIAL}` });
  });

  it("knows nothing from an error, another page's answer, an access it doesn't know, or one that names none", async () => {
    for (const answer of [
      () => Response.json({ error: "not_found" }, { status: 404 }),
      () => Response.json({ pageId: "zzzzzzzzzz", access: "link" }),
      (body: Record<string, unknown>) => Response.json({ pageId: body.pageId, access: "everyone" }),
      (body: Record<string, unknown>) => Response.json({ pageId: body.pageId }),
    ]) {
      const { fetch } = service(answer);
      const client = createPagesClient({ access: () => ({ kind: "desktop", url: FAKE_TOKEN_URL, token: FAKE_DESKTOP_TOKEN }), fetch });
      expect(await client.currentAccess(PAGE, signal())).toBeNull();
    }
  });

  it("does not ask with a Cloud home's signature, which the service's access page does not take", async () => {
    const { seen, fetch } = service(() => Response.json({}));
    const client = createPagesClient({ access: () => ({ kind: "home", url: FAKE_TOKEN_URL, machineId: "m", secret: "s" }), fetch });
    expect(await client.currentAccess(PAGE, signal())).toBeNull();
    expect(seen).toHaveLength(0);
  });
});
