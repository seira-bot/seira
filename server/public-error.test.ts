import type { IncomingMessage } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { ERROR_REF_FORMAT } from "../shared/error-ref.ts";
import { placeConfirmed, placeLostAs, PLACE_LOST_MESSAGE } from "./place-lost.ts";
import { GENERIC_PUBLIC_ERROR, isPublicError, PublicError, publicErrorMessage, publicErrorBody, PUBLIC_ERROR_MARK, inheritingPublicDecision, upstreamFailure, withheld } from "./public-error.ts";
import { userErrorThrown } from "./user-errors.ts";
import { WebhookRequestError } from "./webhook-requests.ts";

describe("publicErrorMessage", () => {
  it("returns the message of an Error without its stack", () => {
    const text = publicErrorMessage(new Error("The call was not run."));
    expect(text).toBe("The call was not run.");
    expect(text).not.toContain(" at ");
  });

  it("answers a thrown non-Error value with the fallback", () => {
    expect(publicErrorMessage("/some/private/path.ts:12")).toBe("Something went wrong. Try again.");
    expect(publicErrorMessage({ stack: "boom" }, "Not run.")).toBe("Not run.");
    expect(publicErrorMessage(new Error(""))).toBe("Something went wrong. Try again.");
  });
});

describe("publicErrorBody", () => {
  it("gives the generic text for an unknown error, and logs the full error with secrets removed", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const internal = new Error("ENOENT: no such file /home/ada/.seira/config.json, token sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789");
      const { error: text, errorRef } = publicErrorBody(internal, "GET /api/example");
      expect(text).toBe(GENERIC_PUBLIC_ERROR);
      expect(text).not.toContain("ENOENT");
      expect(text).not.toContain("/home/ada");
      expect(logged).toHaveBeenCalledTimes(1);
      const line = String(logged.mock.calls[0]![0]);
      expect(errorRef).toMatch(ERROR_REF_FORMAT);
      expect(line.startsWith(`[http] GET /api/example failed (${errorRef}): `)).toBe(true);
      expect(line).toContain("ENOENT");
      expect(line).not.toContain("sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789");
    } finally { logged.mockRestore(); }
  });

  it("gives the fallback for a value that is not an Error, and for a 5xx status", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(publicErrorBody("/srv/private/path.ts:12", "x", "Not run.")).toEqual({ error: "Not run.", errorRef: expect.stringMatching(ERROR_REF_FORMAT) });
      expect(publicErrorBody(Object.assign(new Error("upstream said: internal host db-7"), { status: 502 }), "x")).toEqual({ error: GENERIC_PUBLIC_ERROR, errorRef: expect.stringMatching(ERROR_REF_FORMAT) });
    } finally { logged.mockRestore(); }
  });

  it("keeps the message of a known error, and its 409, when a refused place passes through placeLostAs", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      let caught: unknown;
      try { placeLostAs(WebhookRequestError, () => placeConfirmed(true, { enabled: true })); } catch (error) { caught = error; }
      expect(caught).toBeInstanceOf(WebhookRequestError);
      expect((caught as WebhookRequestError).status).toBe(409);
      expect(isPublicError(caught)).toBe(true);
      expect(publicErrorBody(caught, "x")).toEqual({ error: PLACE_LOST_MESSAGE });
      expect(logged).not.toHaveBeenCalled();
    } finally { logged.mockRestore(); }
  });

  it("makes a new reference for each failure, from Crockford base32 only", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const same = new Error("boom");
      const refs = Array.from({ length: 200 }, () => publicErrorBody(same, "x").errorRef!);
      for (const ref of refs) expect(ref).toMatch(/^ref_[0-9A-HJKMNP-TV-Z]{8}$/);
      expect(new Set(refs).size).toBe(refs.length);
      expect(logged.mock.calls.map(([line]) => /\((ref_\w+)\)/.exec(String(line))?.[1])).toEqual(refs);
    } finally { logged.mockRestore(); }
  });

  it("keeps the message of a PublicError and of a language-pack error", () => {
    expect(publicErrorBody(new PublicError("name is required"), "x")).toEqual({ error: "name is required" });
    expect(publicErrorBody(userErrorThrown("serverError.email.invalid"), "x")).toEqual({ error: "enter a valid email address" });
  });

  it("fails closed: a status, a code or an error key on a plain Error does not make it public", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(publicErrorBody(Object.assign(new Error("unknown instance /srv/x"), { status: 404 }), "x")).toEqual({ error: GENERIC_PUBLIC_ERROR, errorRef: expect.stringMatching(ERROR_REF_FORMAT) });
      expect(publicErrorBody(Object.assign(new Error("db-7 refused"), { errorKey: "serverError.example" }), "x")).toEqual({ error: GENERIC_PUBLIC_ERROR, errorRef: expect.stringMatching(ERROR_REF_FORMAT) });
      expect(isPublicError(Object.assign(new Error("x"), { status: 400 }))).toBe(false);
    } finally { logged.mockRestore(); }
  });
});

describe("marked classes and withheld errors", () => {
  class ExampleRefusal extends Error {
    readonly [PUBLIC_ERROR_MARK] = true;
    readonly status = 409;
  }

  it("keeps the message of a class that sets the public mark, whatever its status", () => {
    expect(isPublicError(new ExampleRefusal("This name is taken."))).toBe(true);
    expect(publicErrorBody(new ExampleRefusal("This name is taken."), "x")).toEqual({ error: "This name is taken." });
  });

  it("gives the generic text, and logs, for an error that took back its public mark", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const outside = withheld(new ExampleRefusal("remote said: host db-7 refused"));
      expect(isPublicError(outside)).toBe(false);
      expect(publicErrorBody(outside, "x")).toEqual({ error: GENERIC_PUBLIC_ERROR, errorRef: expect.stringMatching(ERROR_REF_FORMAT) });
      expect(String(logged.mock.calls[0]![0])).toContain("db-7");
    } finally { logged.mockRestore(); }
  });

  it("gives the fallback for a value that is not an Error, even when it has a mark", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(publicErrorBody({ [PUBLIC_ERROR_MARK]: true, message: "/srv/private" }, "x", "Not run.")).toEqual({ error: "Not run.", errorRef: expect.stringMatching(ERROR_REF_FORMAT) });
    } finally { logged.mockRestore(); }
  });

  it("gives the generic text for a PublicError that was withheld: the explicit decision wins over the type", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const outside = withheld(new PublicError("remote said: host db-7 refused", 502));
      expect(isPublicError(outside)).toBe(false);
      expect(publicErrorBody(outside, "x")).toEqual({ error: GENERIC_PUBLIC_ERROR, errorRef: expect.stringMatching(ERROR_REF_FORMAT) });
      expect(outside.status).toBe(502);
      expect(String(logged.mock.calls[0]![0])).toContain("db-7");
    } finally { logged.mockRestore(); }
  });

  it("keeps the decision of the source when one error wraps another", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const own = new ExampleRefusal("This name is taken.");
      const outside = withheld(new ExampleRefusal("remote said: host db-7 refused"));
      expect(isPublicError(inheritingPublicDecision(own, new ExampleRefusal(own.message)))).toBe(true);
      expect(isPublicError(inheritingPublicDecision(outside, new ExampleRefusal(outside.message)))).toBe(false);
      expect(isPublicError(inheritingPublicDecision(new Error("library text"), new PublicError("library text")))).toBe(false);
    } finally { logged.mockRestore(); }
  });
});

describe("upstreamFailure", () => {
  const request = (headers: Record<string, string>) => ({ headers }) as unknown as IncomingMessage;
  const body = publicErrorBody(new PublicError("auth.example refused the sign-in."), "test");

  it("answers 502 to a request that did not come through Cloudflare", () => {
    expect(upstreamFailure(request({}), body)).toEqual({ status: 502, body: { error: "auth.example refused the sign-in." } });
  });

  it("answers 500 through Cloudflare, so its page does not replace the error text", () => {
    expect(upstreamFailure(request({ "cf-ray": "0000000000000000-AAA" }), body)).toEqual({ status: 500, body: { error: "auth.example refused the sign-in." } });
  });

  it("keeps the reference of an internal error", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const internal = publicErrorBody(new Error("connect ECONNREFUSED"), "test", "Not reached.");
      expect(upstreamFailure(request({}), internal).body).toEqual({ error: "Not reached.", errorRef: internal.errorRef });
    } finally { logged.mockRestore(); }
  });

  it("takes only text that publicErrorBody chose", () => {
    // @ts-expect-error a plain string can hold the words of an internal error
    expect(upstreamFailure(request({}), { error: "connect ECONNREFUSED 10.0.0.7:8443" }).status).toBe(502);
  });
});
