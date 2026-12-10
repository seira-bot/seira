import { describe, expect, it } from "vitest";

import type { RequestAuth } from "../request-auth.ts";
import { whatsappAgentAllowed, whatsappAgentOwner, whatsappAgentPolicy } from "./eligibility.ts";
import type { WhatsAppAgentServer } from "./eligibility.ts";

const OWN: WhatsAppAgentServer = { hosted: false, sharedFullAccess: false, team: false, personalCloud: false, shared: false, admins: [] };
const session = (email: string | undefined, scopes: string[] = ["admin"], token?: true): RequestAuth =>
  ({ kind: "session", via: "cookie", scopes, session: { email, scopes, label: "device", ...(token ? { token } : {}) } }) as never;
const app: RequestAuth = { kind: "loopback", scopes: ["admin"] } as never;
const service: RequestAuth = { kind: "loopback", scopes: ["admin"], trust: "service" } as never;

describe("where WhatsApp agents may run", () => {
  it.each([
    ["one person's computer or server", OWN, true],
    ["one admin named by address", { ...OWN, admins: ["owner@example.com"] }, true],
    ["a Cloud Seira runs for one person", { ...OWN, personalCloud: true }, true],
    ["an admin list for a whole domain", { ...OWN, admins: ["@example.com"] }, false],
    ["two admins", { ...OWN, admins: ["a@example.com", "b@example.com"] }, false],
    ["members on the sign-in list", { ...OWN, shared: true }, false],
    ["a team's Cloud", { ...OWN, team: true, shared: true }, false],
    ["a team's Cloud whose member list reads empty", { ...OWN, team: true }, false],
    ["a hosted workspace", { ...OWN, hosted: true }, false],
    ["a hosted workspace whose members read as nobody", { ...OWN, hosted: true, shared: false }, false],
    ["a shared workspace with full access", { ...OWN, hosted: true, sharedFullAccess: true, shared: true }, false],
    ["full access alone", { ...OWN, sharedFullAccess: true }, false],
  ] as const)("%s: %s", (_name, server, allowed) => {
    expect(whatsappAgentAllowed(server)).toBe(allowed);
    expect(whatsappAgentPolicy(() => server).available()).toBe(allowed);
  });
});

describe("who may set up a WhatsApp agent", () => {
  it("lets the app on one person's computer and that person's session do it, never a service or a script", () => {
    expect(whatsappAgentOwner(OWN, app)).toBe(true);
    expect(whatsappAgentOwner(OWN, service)).toBe(false);
    expect(whatsappAgentOwner(OWN, session(undefined))).toBe(true);
    expect(whatsappAgentOwner(OWN, session(undefined, ["admin"], true))).toBe(false);
    expect(whatsappAgentOwner(OWN, session(undefined, ["chat"]))).toBe(false);
  });

  it("lets only the one admin named by address do it", () => {
    const server = { ...OWN, admins: ["owner@example.com"] };
    expect(whatsappAgentOwner(server, session("owner@example.com"))).toBe(true);
    expect(whatsappAgentOwner(server, session("Owner@Example.com"))).toBe(true);
    expect(whatsappAgentOwner(server, session("other@example.com"))).toBe(false);
  });

  it("on a Cloud for one person lets its owner's session do it, not a script or the machine itself", () => {
    const server = { ...OWN, personalCloud: true };
    expect(whatsappAgentOwner(server, session("owner@example.com"))).toBe(true);
    expect(whatsappAgentOwner(server, session("owner@example.com", ["admin"], true))).toBe(false);
    expect(whatsappAgentOwner(server, app)).toBe(false);
  });

  it.each([
    ["a team's Cloud", { ...OWN, team: true }],
    ["a hosted workspace", { ...OWN, hosted: true }],
    ["a shared workspace with full access", { ...OWN, hosted: true, sharedFullAccess: true }],
    ["members on the sign-in list", { ...OWN, shared: true }],
  ] as const)("refuses every admin on %s", (_name, server) => {
    for (const auth of [app, session(undefined), session("owner@example.com")]) {
      expect(whatsappAgentOwner(server, auth)).toBe(false);
      expect(whatsappAgentPolicy(() => server).owner(auth)).toBe(false);
    }
  });

  it("reads the server at each request", () => {
    let server: WhatsAppAgentServer = OWN;
    const policy = whatsappAgentPolicy(() => server);
    expect(policy.owner(app)).toBe(true);
    server = { ...OWN, shared: true };
    expect(policy.available()).toBe(false);
    expect(policy.owner(app)).toBe(false);
  });
});
