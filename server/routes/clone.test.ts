import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { expect, it, vi } from "vitest";

import type { CloneSource } from "../clone-move/source.ts";
import { ADD_WINDOW_MS } from "../passkey-enrollment.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createCloneRoutes, createCloneTargetRoutes, SETTLED_PASSKEY_MS } from "./clone.ts";
import { PASS, type RouteContext } from "./table.ts";

const NOW = 1_000_000_000, operation = "0b0f0c0e-1111-4222-8333-444455556666";
type Session = Extract<RequestAuth, { kind: "session" }>["session"];
const signedIn = (session: Partial<Session> = {}, scopes = ["admin", "client"]) => ({ kind: "session", via: "cookie", scopes, session: { id: "s", createdAt: NOW - 1, passkeyId: "key", ...session } }) as RequestAuth;

function response() {
  const said = { status: 0, body: undefined as any };
  const res = { setHeader: () => {}, writeHead: (status: number) => { said.status = status; }, end: (text: string) => { said.body = JSON.parse(text); } };
  return { said, res: res as unknown as ServerResponse };
}
const request = (body: unknown) => Object.assign(Readable.from([JSON.stringify(body)]), { headers: { "content-type": "application/json" } }) as unknown as IncomingMessage;

function routes(source: Partial<CloneSource> | null, live = () => true) {
  const audit = vi.fn();
  const route = createCloneRoutes({ source: source as CloneSource, passkeyAddedAt: (id) => id === "key" ? NOW - SETTLED_PASSKEY_MS : id === "new" ? NOW - SETTLED_PASSKEY_MS + 1 : null, adminSession: live, audit, now: () => NOW });
  const send = async (step: string, auth: RequestAuth, body: unknown = { operation }) => {
    const { said, res } = response();
    const out = await route({ req: request(body), res, path: `/api/clone${step && `/${step}`}`, method: step ? "POST" : "GET", auth } as RouteContext);
    return out === PASS ? PASS : said;
  };
  return { send, audit };
}

it("confirms and undoes only for an admin who signed in with a passkey a moment ago", async () => {
  const confirm = vi.fn(async () => ({ operation, state: "frozen" }) as never), undo = vi.fn(async (_operation: string, _refusal?: string | null) => ({ operation, state: "resumed" }) as never);
  const { send, audit } = routes({ confirm, undo });
  const OWNERS_FROM = 6;
  const others: RequestAuth[] = [
    { kind: "loopback", scopes: ["admin", "client"] }, signedIn({}, ["client"]), signedIn({ token: true }), signedIn({ pairedDevice: true }), signedIn({ moveOut: "x" }), signedIn({ moveIn: "x" }),
    signedIn({ passkeyId: undefined, email: "owner@example.test" }), signedIn({ createdAt: NOW - ADD_WINDOW_MS }), signedIn({ passkeyId: "new" }), signedIn({ passkeyId: "gone" }),
  ];
  for (const auth of others) expect(await send("confirm", auth)).toMatchObject({ status: 403 });
  for (const auth of others.slice(0, OWNERS_FROM)) expect(await send("undo", auth)).toMatchObject({ status: 403 });
  expect([confirm.mock.calls, undo.mock.calls, audit.mock.calls]).toEqual([[], [], []]);
  // What an undo may do without the passkey, the source decides: it knows whether this server stopped.
  for (const auth of others.slice(OWNERS_FROM)) await send("undo", auth);
  expect(undo.mock.calls.map(([, refusal]) => refusal)).toEqual(others.slice(OWNERS_FROM).map(() => expect.stringContaining("passkey")));
  audit.mockClear();
  expect(await send("confirm", signedIn())).toMatchObject({ status: 200, body: { clone: { state: "frozen" } } });
  expect(await send("undo", signedIn())).toMatchObject({ status: 200, body: { clone: { state: "resumed" } } });
  expect(undo).toHaveBeenLastCalledWith(operation, null);
  expect(audit.mock.calls.map(([, , row]) => row.action)).toEqual(["clone.confirm", "clone.undo"]);
});

it("tells the screen whether this sign-in may stop the server, and passes on that files may stay behind", async () => {
  const confirm = vi.fn(async () => ({ operation }) as never);
  const { send, audit } = routes({ view: async () => null, confirm });
  const told = async (auth: RequestAuth) => (await send("", auth) as { body: unknown }).body;
  expect(await told(signedIn())).toEqual({ clone: null, passkey: "ready" });
  expect(await told(signedIn({ passkeyId: "new" }))).toEqual({ clone: null, passkey: "new" });
  for (const old of [{ passkeyId: undefined }, { createdAt: NOW - ADD_WINDOW_MS }]) expect(await told(signedIn(old))).toEqual({ clone: null, passkey: "sign-in" });
  await send("confirm", signedIn());
  await send("confirm", signedIn(), { operation, leaveOut: true });
  expect(confirm.mock.calls).toEqual([[operation, false], [operation, true]]);
  expect(audit.mock.calls.map(([, , row]) => row.changed)).toEqual([undefined, ["leaveOut"]]);
});

it("says plainly that a new passkey must wait", async () => {
  expect(await routes({ confirm: vi.fn() }).send("confirm", signedIn({ passkeyId: "new" }))).toMatchObject({ status: 403, body: { error: expect.stringContaining("24 hours") } });
});

it("does nothing for a session that ends while its request arrives", async () => {
  const confirm = vi.fn();
  let asked = 0;
  expect(await routes({ confirm }, () => (asked += 1) === 1).send("confirm", signedIn())).toMatchObject({ status: 403 });
  expect(confirm).not.toHaveBeenCalled();
});

it("says plainly that a record could not be saved, without the system's own words", async () => {
  const { send, audit } = routes({ undo: async () => { throw Object.assign(new Error("ENOSPC: /srv/secret-folder"), { code: "ENOSPC" }); } });
  const answer = await send("undo", signedIn());
  expect(answer).toMatchObject({ status: 507, body: { error: expect.stringContaining("couldn't save") } });
  expect(JSON.stringify(answer)).not.toContain("secret-folder");
  expect(audit).not.toHaveBeenCalled();
});

it("isn't there on a server that isn't the person's own", async () => {
  expect(await routes(null).send("", signedIn())).toBe(PASS);
  expect(await createCloneTargetRoutes(null, null)(request({}), response().res, "/api/clone/target/open", "POST", new URLSearchParams())).toBe(false);
});
