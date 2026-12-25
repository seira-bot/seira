// A team suggestion for a conversation the caller cannot see answers 404 and never reaches the store.
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { RequestAuth } from "../request-auth.ts";
import type { Store } from "../store.ts";
import { NEWER_PACKAGE_MESSAGE } from "../../shared/package-format.ts";
import { createTeamRoutes, type TeamRouteDeps } from "./teams.ts";
import type { RouteContext } from "./table.ts";

const admin: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const member: RequestAuth = { kind: "loopback", trust: "service", scopes: ["client"] };
const NOT_FOUND = { error: "This conversation was not found." };

function fixture() {
  const touched: string[] = [];
  const store = new Proxy({}, {
    get(_target, property) {
      touched.push(String(property));
      throw new Error(`The route reached the store: ${String(property)}`);
    },
  }) as unknown as Store;
  const deps = {
    store,
    routines: () => null,
    orgLibrary: () => null,
    broadcast: vi.fn(),
    publicBot: vi.fn(),
    publicGroupState: vi.fn(),
    groupWithThread: vi.fn(),
    defaultSelection: vi.fn(),
    packageImportDeps: vi.fn(),
    threadShown: () => (id: string) => id !== "t-hidden",
  } as unknown as TeamRouteDeps;
  const handler = createTeamRoutes(deps);
  const send = async (method: string, path: string, auth: RequestAuth, body: unknown) => {
    let answer: { status: number; body: unknown } | undefined;
    const ctx = {
      req: {} as IncomingMessage,
      res: {} as ServerResponse,
      url: new URL(`http://localhost${path}`),
      path,
      method,
      auth,
      json: (_res: ServerResponse, status: number, reply: unknown) => { answer = { status, body: reply }; },
      readBody: async () => body,
    } as unknown as RouteContext;
    await handler(ctx);
    return answer;
  };
  const call = (path: string, auth: RequestAuth, threadId: string) => send("POST", path, auth, { threadId, keep: [] });
  const load = (method: string, path: string, body: unknown = {}) => send(method, path, admin, body);
  return { call, load, touched };
}

describe("team suggestion visibility", () => {
  it("answers 404 when an admin creates a team for a hidden conversation", async () => {
    const { call, touched } = fixture();
    expect(await call("/api/teams/suggestion/msg-1", admin, "t-hidden")).toEqual({ status: 404, body: NOT_FOUND });
    expect(touched).toEqual([]);
  });

  it("answers 404 when an admin skips a suggestion in a hidden conversation", async () => {
    const { call, touched } = fixture();
    expect(await call("/api/teams/suggestion/msg-1/skip", admin, "t-hidden")).toEqual({ status: 404, body: NOT_FOUND });
    expect(touched).toEqual([]);
  });

  it("answers 403 to a member before it checks the conversation", async () => {
    const { call, touched } = fixture();
    const answer = await call("/api/teams/suggestion/msg-1", member, "t-hidden");
    expect(answer?.status).toBe(403);
    expect(touched).toEqual([]);
  });
});

const CATALOG = {
  format: "seira.catalog", version: 1,
  teams: [{ slug: "newer", name: "Newer", summary: "A team", category: "Work", manifest: "teams/newer/newer.seirateam.json", readme: "teams/newer/README.md", members: 1, skills: [] }],
};

describe("a template that this Seira cannot read", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("answers with the reason and its code, from the team library and from a GitHub link", async () => {
    const raw = "https://raw.githubusercontent.com/";
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const url = String(input);
      expect(url.startsWith(raw)).toBe(true);
      return new Response(JSON.stringify(url.endsWith("catalog.json") ? CATALOG : { format: "seira.package", version: 99 }));
    }));
    const { load } = fixture();
    const body = { error: NEWER_PACKAGE_MESSAGE, errorCode: "SEI-BOT-147" };
    expect(await load("GET", "/api/team-library/teams/newer")).toEqual({ status: 502, body });
    expect(await load("POST", "/api/team-library/github", { url: "https://github.com/ada/teams/blob/main/newer.json" })).toEqual({ status: 400, body });
  });

  it("answers with the reason and its code for an old team file, chosen as a file or from a GitHub link", async () => {
    const file = { format: "seira.team", version: 99 };
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(file))));
    const { load } = fixture();
    const refused = { status: 400, body: { error: "Team file version is not supported", errorCode: "SEI-BOT-146" } };
    expect(await load("POST", "/api/teams/import", file)).toEqual(refused);
    expect(await load("POST", "/api/team-library/github", { url: "https://github.com/ada/teams/blob/main/old.json" })).toEqual(refused);
    expect(await load("POST", "/api/teams/import", { format: "other" })).toEqual({ status: 400, body: { error: "This is not a Seira team file", errorCode: "SEI-BOT-145" } });
  });

  it.each([
    ["GitHub has no such file", () => new Response("", { status: 404 }), 404, "GitHub returned HTTP 404", "SEI-TEAM-130"],
    ["GitHub fails", () => new Response("", { status: 503 }), 502, "GitHub returned HTTP 503", "SEI-TEAM-301"],
    ["GitHub limits the calls", () => new Response("", { status: 429 }), 502, "GitHub returned HTTP 429", "SEI-TEAM-301"],
    ["the file says that it is too large", () => new Response("{}", { headers: { "content-length": "2000000" } }), 502, "The remote team file is too large", "SEI-BOT-149"],
    ["the file is too large", () => new Response("x".repeat(1_000_001)), 502, "The remote team file is too large", "SEI-BOT-149"],
  ])("answers the code when %s", async (_case, answer, status, error, errorCode) => {
    vi.stubGlobal("fetch", vi.fn(async () => answer()));
    const { load } = fixture();
    expect(await load("GET", "/api/team-library/teams/newer")).toEqual({ status, body: { error, errorCode } });
    expect(await load("GET", "/api/team-library/catalog")).toEqual({ status: 502, body: { error, errorCode } });
    const fromLink = { status: status === 404 ? 404 : 400, body: { error, errorCode } };
    for (const file of ["team.json", "team.md"]) {
      expect(await load("POST", "/api/team-library/github", { url: `https://github.com/ada/teams/blob/main/${file}` }), file).toEqual(fromLink);
    }
  });

  it("answers the code of a template folder of the team library that GitHub does not serve", async () => {
    const folder = { ...CATALOG, teams: CATALOG.teams.map((team) => ({ ...team, folder: `teams/${team.slug}` })) };
    for (const [status, expected, errorCode] of [[404, 404, "SEI-TEAM-130"], [500, 502, "SEI-TEAM-301"]] as const) {
      vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => String(input).endsWith("catalog.json") ? new Response(JSON.stringify(folder)) : new Response("", { status })));
      expect(await fixture().load("GET", "/api/team-library/teams/newer")).toMatchObject({ status: expected, body: { errorCode } });
    }
  });
});
