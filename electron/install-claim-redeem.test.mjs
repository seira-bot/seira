import { describe, expect, it, vi } from "vitest";

import { ControlPlaneError } from "./control-plane-client.mjs";
import { installClaimMessage, redeemInstallClaim } from "./install-claim-redeem.mjs";

const ORIGIN = "https://cloud.example.test";
const TOKEN = `sic_${"a".repeat(43)}`;
const KEY = `sie_${"b".repeat(43)}`;
const ACCESS = `omc_${"c".repeat(43)}`;
const identity = { deviceName: "vps-1", platform: "linux", appVersion: "0.1.208" };
const answer = (body, init = {}) => new Response(JSON.stringify(body), { status: init.status ?? 200, headers: { "content-type": "application/json", ...init.headers } });
const good = { accessToken: ACCESS, expiresAt: 1, device: { id: "dev_1" }, account: { id: "acct_1", email: "Ada@Example.com" }, claim: { id: "icl_1", eventKey: KEY } };

describe("redeemInstallClaim", () => {
  it("posts the token and the device facts without credentials, and returns the sign-in and the event key", async () => {
    const fetchImpl = vi.fn(async () => answer(good));
    expect(await redeemInstallClaim({ origin: ORIGIN, token: TOKEN, identity, fetchImpl })).toEqual({ accessToken: ACCESS, account: { id: "acct_1", email: "ada@example.com" }, eventKey: KEY });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(`${ORIGIN}/api/cloud/install-claims/redeem`);
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    expect(init.headers.get("authorization")).toBeNull();
    expect(JSON.parse(init.body)).toEqual({ token: TOKEN, deviceName: "vps-1", platform: "linux", appVersion: "0.1.208" });
  });

  it("cleans the device name and falls back to a neutral one", async () => {
    const fetchImpl = vi.fn(async () => answer(good));
    await redeemInstallClaim({ origin: ORIGIN, token: TOKEN, identity: { deviceName: "  a\nb  ", platform: "plan9", appVersion: "bad version" }, fetchImpl });
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toMatchObject({ deviceName: "a b", platform: "linux", appVersion: "0.0.0" });
    await redeemInstallClaim({ origin: ORIGIN, token: TOKEN, identity: { deviceName: "", platform: "linux" }, fetchImpl });
    expect(JSON.parse(fetchImpl.mock.calls[1][1].body).deviceName).toBe("Seira server");
  });

  it.each([
    [410, { error: "expired" }, "claim_expired"],
    [403, { error: "device_limit" }, "device_limit"],
    [403, { error: "other" }, "request_failed"],
    [429, { error: "rate_limited" }, "rate_limited"],
    [400, { error: "invalid_request" }, "request_failed"],
    [500, null, "request_failed"],
  ])("maps %s to %s", async (status, body, code) => {
    const fetchImpl = async () => answer(body, { status, headers: { "retry-after": "30" } });
    const error = await redeemInstallClaim({ origin: ORIGIN, token: TOKEN, identity, fetchImpl }).catch((caught) => caught);
    expect(error).toBeInstanceOf(ControlPlaneError);
    expect(error.code).toBe(code);
    expect(error.message).not.toContain(TOKEN);
    expect(installClaimMessage(error)).not.toContain(TOKEN);
    if (code === "rate_limited") expect(error.retryAfterMs).toBe(30_000);
  });

  it("maps a network failure, a bad origin, a bad token and a bad answer", async () => {
    const down = await redeemInstallClaim({ origin: ORIGIN, token: TOKEN, identity, fetchImpl: async () => { throw new Error("offline"); } }).catch((caught) => caught);
    expect(down.code).toBe("network_unavailable");
    const origin = await redeemInstallClaim({ origin: "http://cloud.example.test", token: TOKEN, identity, fetchImpl: vi.fn() }).catch((caught) => caught);
    expect(origin.code).toBe("control_plane_unavailable");
    const fetchImpl = vi.fn();
    const token = await redeemInstallClaim({ origin: ORIGIN, token: "sic_short", identity, fetchImpl }).catch((caught) => caught);
    expect(token.code).toBe("claim_expired");
    expect(fetchImpl).not.toHaveBeenCalled();
    for (const body of [{ ...good, accessToken: "x" }, { ...good, claim: { eventKey: "sie_x" } }, { ...good, account: { id: "", email: "a@b.co" } }, { ...good, account: { id: "a", email: "nope" } }, {}]) {
      const bad = await redeemInstallClaim({ origin: ORIGIN, token: TOKEN, identity, fetchImpl: async () => answer(body) }).catch((caught) => caught);
      expect(bad.code).toBe("invalid_response");
    }
  });

  it("words each failure for a person without a code or an endpoint", () => {
    for (const code of ["claim_expired", "device_limit", "rate_limited", "network_unavailable", "request_failed", "invalid_response"]) {
      expect(installClaimMessage(new ControlPlaneError(code))).toMatch(/^[A-Z][^/_]*\.$/);
    }
    expect(installClaimMessage(new Error("boom"))).toContain("Make a new one in the Seira app");
  });
});
