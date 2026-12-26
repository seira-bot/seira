import { expect, it } from "vitest";

import type { RequestAuth } from "../request-auth.ts";
import { guestService } from "./guest-service.ts";

const session = (id: string, scopes: string[], more: object = {}) => ({ kind: "session", session: { id, scopes, ...more }, scopes }) as unknown as RequestAuth;
const loopback = (more: object = {}) => ({ kind: "loopback", scopes: ["admin"], ...more }) as unknown as RequestAuth;
const service = (desktop: boolean) => guestService({
  origin: "https://estates.example", team: false, desktop, scopes: (id) => ({ admin: ["admin"], lowered: ["chat"] } as Record<string, string[]>)[id],
}).guests!;

it("counts only a person as the one who asks, not a program on the server's own machine", () => {
  for (const desktop of [true, false]) {
    const { person } = service(desktop);
    expect(person(session("admin", ["admin"]))).toBe(true);
    expect(person(session("admin", ["admin"], { token: true })), "a script token").toBe(false);
    expect(person(session("member", ["chat"]))).toBe(false);
    expect(person(session("lowered", ["admin"])), "no longer an admin").toBe(false);
    expect(person(session("gone", ["admin"])), "signed out").toBe(false);
  }
  expect(service(false).person(loopback())).toBe(false);
  expect(service(true).person(loopback())).toBe(true);
  expect(service(true).person(loopback({ companionDevice: { id: "p" } })), "a paired phone").toBe(false);
});

it("has no credential for the channel, and is not there without a service", () => {
  expect(service(true).credential()).toBeNull();
  expect(guestService({ origin: null, team: false, desktop: true, scopes: () => undefined })).toEqual({});
});
