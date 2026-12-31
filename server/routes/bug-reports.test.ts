import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import type { BugDraftView } from "../../shared/bug-offer.ts";
import type { BugReportRow } from "../../shared/bug-report-list.ts";
import { json, readBody } from "../harness/http.ts";
import type { DraftRefusal } from "../host/devs-reports.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createBugReportRoutes, type BugReportRoutesDeps } from "./bug-reports.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

const ANA_DRAFT = "draft-ana-0001";
const view = (id: string, state: BugDraftView["state"] = "offer"): BugDraftView => ({
  id, from: "error", by: "Scout", state, title: "A turn stops: x is not a function", description: "What happened", diagnostics: "## Error",
  included: { version: "0.1.179", platform: "linux x64", activity: 0 }, direct: true, formUrl: "https://github.com/seira-bot/seira/issues/new",
});

const row = (id: string, threadId: string): BugReportRow => ({ id, at: 1, title: "A turn stops", threadId, state: "draft" });

/** Two members on one server: Ana asked for the report in the room, Budi sees the room too, and "private" is Ana's own chat. */
function reports(options: { send?: BugDraftView | DraftRefusal; dismiss?: "ok" | "gone" | "busy" } = {}) {
  const calls: string[] = [];
  const digests: Array<string | undefined> = [];
  const fake: BugReportRoutesDeps["reports"] = {
    list: (person) => { calls.push(`list ${person}`); return person === "ana" ? [row("draft-private1", "private"), row(ANA_DRAFT, "room"), row("draft-hidden01", "gone")] : []; },
    draftThread: (id) => (id === ANA_DRAFT ? "room" : id === "draft-private1" ? "private" : null),
    viewDraft: (id, person) => { calls.push(`view ${id} ${person}`); return person === "ana" ? view(id) : null; },
    sendDraft: async (id, person, digest) => { calls.push(`send ${id} ${person}`); digests.push(digest); return person === "ana" ? options.send ?? view(id, "sent") : { error: "gone" }; },
    dismissDraft: (id, person) => { calls.push(`dismiss ${id} ${person}`); return person === "ana" ? options.dismiss ?? "ok" : "gone"; },
    fromError: (threadId, text, person) => { calls.push(`error ${threadId} ${person}`); return /TypeError/.test(text) ? view("draft-new-0001") : null; },
  };
  return { fake, calls, digests };
}

async function serve(fake: BugReportRoutesDeps["reports"]): Promise<string> {
  const routes = [createBugReportRoutes({
    reports: fake,
    person: (auth) => (auth as unknown as { who: string }).who,
    sees: (auth, threadId) => threadId === "room" || (threadId === "private" && (auth as unknown as { who: string }).who === "ana"),
  })];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const auth = { kind: "loopback", scopes: ["chat"], who: String(req.headers["x-who"] ?? "") } as unknown as RequestAuth;
    const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
    if (!handled) json(res, 404, { from: "inline routes" });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const as = (who: string, init: RequestInit = {}) => ({ ...init, headers: { "content-type": "application/json", "x-who": who } });

describe("a bug report draft through the route table (AC-11)", () => {
  it("opens, goes and goes away only for the person it is for", async () => {
    const { fake, calls } = reports();
    const base = await serve(fake);
    expect((await fetch(`${base}/api/bug-reports/drafts/${ANA_DRAFT}`, as("budi"))).status).toBe(404);
    expect((await fetch(`${base}/api/bug-reports/drafts/${ANA_DRAFT}/send`, as("budi", { method: "POST" }))).status).toBe(404);
    expect((await fetch(`${base}/api/bug-reports/drafts/${ANA_DRAFT}/dismiss`, as("budi", { method: "POST" }))).status).toBe(404);

    const read = await fetch(`${base}/api/bug-reports/drafts/${ANA_DRAFT}`, as("ana"));
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ id: ANA_DRAFT, state: "offer" });
    const sent = await fetch(`${base}/api/bug-reports/drafts/${ANA_DRAFT}/send`, as("ana", { method: "POST" }));
    expect(sent.status).toBe(200);
    expect(await sent.json()).toMatchObject({ state: "sent" });
    const dismissed = await fetch(`${base}/api/bug-reports/drafts/${ANA_DRAFT}/dismiss`, as("ana", { method: "POST" }));
    expect(dismissed.status).toBe(204);
    expect(calls).toEqual([`view ${ANA_DRAFT} budi`, `send ${ANA_DRAFT} budi`, `dismiss ${ANA_DRAFT} budi`, `view ${ANA_DRAFT} ana`, `send ${ANA_DRAFT} ana`, `dismiss ${ANA_DRAFT} ana`]);
  });

  it("answers a conversation the reader cannot see as if the draft were gone, without asking about it", async () => {
    const { fake, calls } = reports();
    const base = await serve(fake);
    const hidden = await fetch(`${base}/api/bug-reports/drafts/draft-private1`, as("budi"));
    expect(hidden.status).toBe(404);
    expect(await hidden.json()).toEqual({ error: "That report is gone." });
    expect((await fetch(`${base}/api/bug-reports/drafts/unknown-draft1`, as("ana"))).status).toBe(404);
    const made = await fetch(`${base}/api/bug-reports/drafts`, as("budi", { method: "POST", body: JSON.stringify({ threadId: "private", error: "TypeError: x" }) }));
    expect(made.status).toBe(404);
    expect(calls).toEqual([]);
  });

  it("gives the same status and body for an unknown id, a hidden conversation and the draft of another person", async () => {
    const { fake } = reports();
    const base = await serve(fake);
    const cases: Array<[string, string, string]> = [
      ["unknown id", "unknown-draft1", "ana"],
      ["hidden conversation", "draft-private1", "budi"],
      ["draft of another person", ANA_DRAFT, "budi"],
    ];
    for (const [action, method] of [["", "GET"], ["/send", "POST"], ["/dismiss", "POST"]] as const) {
      const answers: Array<{ status: number; body: string }> = [];
      for (const [, id, who] of cases) {
        const res = await fetch(`${base}/api/bug-reports/drafts/${id}${action}`, as(who, { method }));
        answers.push({ status: res.status, body: await res.text() });
      }
      expect(answers[0]).toEqual({ status: 404, body: JSON.stringify({ error: "That report is gone." }) });
      expect(answers[1]).toEqual(answers[0]);
      expect(answers[2]).toEqual(answers[0]);
    }
  });

  it("passes the digest the client read, and answers a changed report with a plain message", async () => {
    const digest = "a".repeat(64);
    const same = reports();
    const base = await serve(same.fake);
    const sent = await fetch(`${base}/api/bug-reports/drafts/${ANA_DRAFT}/send`, as("ana", { method: "POST", body: JSON.stringify({ digest }) }));
    expect(sent.status).toBe(200);
    expect(same.digests).toEqual([digest]);
    const without = await fetch(`${base}/api/bug-reports/drafts/${ANA_DRAFT}/send`, as("ana", { method: "POST", body: "{}" }));
    expect(without.status).toBe(200);
    expect(same.digests).toEqual([digest, undefined]);
    const bad = await fetch(`${base}/api/bug-reports/drafts/${ANA_DRAFT}/send`, as("ana", { method: "POST", body: JSON.stringify({ digest: "nope" }) }));
    expect(same.digests.at(-1)).toBeUndefined();
    expect(bad.status).toBe(200);
    const changed = await serve(reports({ send: { error: "changed", view: view(ANA_DRAFT) } }).fake);
    const refused = await fetch(`${changed}/api/bug-reports/drafts/${ANA_DRAFT}/send`, as("ana", { method: "POST", body: JSON.stringify({ digest }) }));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "This report changed. Check it again before you send it.", changed: true, draft: view(ANA_DRAFT) });
  });

  it("lets an older client that sends no digest recover: 409 with the draft and its digest, then a send with that digest", async () => {
    const current = { ...view(ANA_DRAFT), digest: "b".repeat(64) };
    const { fake } = reports();
    const stateful: BugReportRoutesDeps["reports"] = {
      ...fake,
      sendDraft: async (_id, _person, digest) => (digest === current.digest ? { ...current, state: "sent" as const } : { error: "changed", view: current }),
    };
    const base = await serve(stateful);
    const old = await fetch(`${base}/api/bug-reports/drafts/${ANA_DRAFT}/send`, as("ana", { method: "POST", body: "{}" }));
    expect(old.status).toBe(409);
    const refusal = (await old.json()) as { error: string; changed: boolean; draft: BugDraftView };
    expect(refusal).toMatchObject({ error: "This report changed. Check it again before you send it.", changed: true });
    expect(refusal.draft).toMatchObject({ id: ANA_DRAFT, state: "offer", digest: current.digest });
    const retried = await fetch(`${base}/api/bug-reports/drafts/${ANA_DRAFT}/send`, as("ana", { method: "POST", body: JSON.stringify({ digest: refusal.draft.digest }) }));
    expect(retried.status).toBe(200);
    expect(await retried.json()).toMatchObject({ state: "sent" });
  });

  it("says when a draft is on its way, or could not go", async () => {
    const busy = await serve(reports({ dismiss: "busy", send: { error: "refused", detail: "too long" } }).fake);
    const notNow = await fetch(`${busy}/api/bug-reports/drafts/${ANA_DRAFT}/dismiss`, as("ana", { method: "POST" }));
    expect(notNow.status).toBe(409);
    expect(await notNow.json()).toEqual({ error: "This report is already on its way." });
    const refused = await fetch(`${busy}/api/bug-reports/drafts/${ANA_DRAFT}/send`, as("ana", { method: "POST" }));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "The report could not be sent. Try again later." });
    expect((await fetch(`${busy}/api/bug-reports/drafts/${ANA_DRAFT}/send`, as("ana"))).status).toBe(405);
  });

  it("makes a draft from a failed request only for Seira's own error, for the reader", async () => {
    const { fake, calls } = reports();
    const base = await serve(fake);
    const made = await fetch(`${base}/api/bug-reports/drafts`, as("budi", { method: "POST", body: JSON.stringify({ threadId: "room", error: "TypeError: x is not a function" }) }));
    expect(made.status).toBe(200);
    expect(await made.json()).toMatchObject({ id: "draft-new-0001", state: "offer" });
    const not = await fetch(`${base}/api/bug-reports/drafts`, as("budi", { method: "POST", body: JSON.stringify({ threadId: "room", error: "signed out" }) }));
    expect(not.status).toBe(422);
    const bad = await fetch(`${base}/api/bug-reports/drafts`, as("budi", { method: "POST", body: JSON.stringify({ threadId: "room", error: "TypeError", extra: 1 }) }));
    expect(bad.status).toBe(400);
    expect(calls).toEqual(["error room budi", "error room budi"]);
  });
});

describe("the list of a person's own bug reports", () => {
  it("asks for the reader's reports only, and leaves out a conversation the reader cannot see", async () => {
    const { fake, calls } = reports();
    const base = await serve(fake);
    const ana = await fetch(`${base}/api/bug-reports`, as("ana"));
    expect(ana.status).toBe(200);
    expect(await ana.json()).toEqual({ reports: [row("draft-private1", "private"), row(ANA_DRAFT, "room")], kept: { draftDays: 7, sentDays: 90 } });
    expect(await (await fetch(`${base}/api/bug-reports`, as("budi"))).json()).toMatchObject({ reports: [] });
    expect(calls).toEqual(["list ana", "list budi"]);
    expect((await fetch(`${base}/api/bug-reports`, as("ana", { method: "POST" }))).status).toBe(405);
  });
});
