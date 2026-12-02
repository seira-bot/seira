// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { addPasskey, fromBase64Url, listPasskeys, passkeysWorkHere, removePasskey, signInWithPasskey, toBase64Url } from "./passkeys";

class FakeCredential { id = "cred-1"; type = "public-key"; rawId = new Uint8Array([1, 2, 3]).buffer; constructor(public response: unknown) {} }
class FakeAssertion { clientDataJSON = new Uint8Array([4]).buffer; authenticatorData = new Uint8Array([5]).buffer; signature = new Uint8Array([6]).buffer; userHandle: ArrayBuffer | null = new Uint8Array([7]).buffer; }
class FakeAttestation {
  clientDataJSON = new Uint8Array([4]).buffer;
  getAuthenticatorData() { return new Uint8Array([8]).buffer; }
  getPublicKey() { return new Uint8Array([9]).buffer; }
  getPublicKeyAlgorithm() { return -7; }
  getTransports() { return ["internal"]; }
}
const reply = (body: unknown, ok = true, status = ok ? 200 : 401) => ({ ok, status, statusText: "", json: async () => body }) as Response;
let get: ReturnType<typeof vi.fn>, create: ReturnType<typeof vi.fn>;
beforeEach(() => {
  get = vi.fn(); create = vi.fn();
  vi.stubGlobal("PublicKeyCredential", FakeCredential);
  vi.stubGlobal("AuthenticatorAssertionResponse", FakeAssertion);
  vi.stubGlobal("AuthenticatorAttestationResponse", FakeAttestation);
  vi.stubGlobal("navigator", { ...navigator, credentials: { get, create } });
});
afterEach(() => vi.unstubAllGlobals());

it("round-trips base64url without padding", () => {
  const bytes = new Uint8Array([251, 255, 190, 0, 1]);
  const text = toBase64Url(bytes.buffer);
  expect(text).toBe("-_--AAE");
  expect([...new Uint8Array(fromBase64Url(text))]).toEqual([...bytes]);
});

it("works only with the browser feature in a secure context", () => {
  vi.stubGlobal("window", { isSecureContext: true });
  expect(passkeysWorkHere()).toBe(true);
  vi.stubGlobal("window", { isSecureContext: false });
  expect(passkeysWorkHere()).toBe(false);
  vi.stubGlobal("window", { isSecureContext: true });
  vi.stubGlobal("PublicKeyCredential", undefined);
  expect(passkeysWorkHere()).toBe(false);
});

it("signs in: asks for options, asks the browser with no listed credentials, sends the assertion", async () => {
  const fetchImpl = vi.fn()
    .mockResolvedValueOnce(reply({ options: { challenge: "AQID", rpId: "seira.example.com", timeout: 1000, userVerification: "required", allowCredentials: [] } }))
    .mockResolvedValueOnce(reply({ session: {} }));
  get.mockResolvedValue(new FakeCredential(new FakeAssertion()));
  expect(await signInWithPasskey("Laptop", fetchImpl)).toEqual({ ok: true, value: null });
  const asked = get.mock.calls[0]![0].publicKey;
  expect(asked.rpId).toBe("seira.example.com");
  expect(asked.allowCredentials).toEqual([]);
  expect(asked.userVerification).toBe("required");
  expect([...new Uint8Array(asked.challenge)]).toEqual([1, 2, 3]);
  const sent = JSON.parse(fetchImpl.mock.calls[1]![1].body);
  expect(fetchImpl.mock.calls[1]![0]).toBe("/api/auth/passkey/verify");
  expect(sent).toEqual({ credential: { id: "cred-1", rawId: "AQID", type: "public-key", response: { clientDataJSON: "BA", authenticatorData: "BQ", signature: "Bg", userHandle: "Bw" } }, label: "Laptop" });
});

it("a closed prompt is a cancel, not an error", async () => {
  const fetchImpl = vi.fn().mockResolvedValue(reply({ options: { challenge: "AQID", rpId: "x.test" } }));
  get.mockRejectedValue(new DOMException("closed", "NotAllowedError"));
  expect(await signInWithPasskey(undefined, fetchImpl)).toEqual({ ok: false, cancelled: true });
  get.mockRejectedValue(new DOMException("other", "SecurityError"));
  expect(await signInWithPasskey(undefined, fetchImpl)).toMatchObject({ ok: false, error: expect.stringContaining("passkey") });
});

it("shows the server's sentence when sign-in is refused", async () => {
  const fetchImpl = vi.fn()
    .mockResolvedValueOnce(reply({ options: { challenge: "AQID", rpId: "x.test" } }))
    .mockResolvedValueOnce(reply({ error: "no", errorKey: "serverError.passkey.failed" }, false, 401));
  get.mockResolvedValue(new FakeCredential(new FakeAssertion()));
  expect(await signInWithPasskey(undefined, fetchImpl)).toEqual({ ok: false, error: expect.stringContaining("passkey") });
});

it("adds: decodes the creation options and sends the attestation parts", async () => {
  const options = { challenge: "AQID", rp: { id: "x.test", name: "S" }, user: { id: "BAU", name: "a@b.test", displayName: "a@b.test" }, pubKeyCredParams: [{ type: "public-key", alg: -7 }], excludeCredentials: [{ type: "public-key", id: "Bw" }], authenticatorSelection: { residentKey: "required" } };
  const row = { id: "cred-1", name: "Laptop", host: "x.test", createdAt: 1, lastUsedAt: null, synced: false };
  const fetchImpl = vi.fn().mockResolvedValueOnce(reply({ options })).mockResolvedValueOnce(reply({ passkey: row }, true, 201));
  create.mockResolvedValue(new FakeCredential(new FakeAttestation()));
  expect(await addPasskey(undefined, fetchImpl)).toEqual({ ok: true, value: row });
  const made = create.mock.calls[0]![0].publicKey;
  expect([...new Uint8Array(made.user.id)]).toEqual([4, 5]);
  expect([...new Uint8Array(made.excludeCredentials[0].id)]).toEqual([7]);
  expect(JSON.parse(fetchImpl.mock.calls[1]![1].body).credential.response).toEqual({ clientDataJSON: "BA", authenticatorData: "CA", publicKey: "CQ", publicKeyAlgorithm: -7, transports: ["internal"] });
});

it("a refused add and a closed prompt on add stop without a second call", async () => {
  const refused = vi.fn().mockResolvedValue(reply({ error: "x", errorKey: "serverError.passkey.signInAgain" }, false, 403));
  expect(await addPasskey(undefined, refused)).toEqual({ ok: false, error: "Sign in again with email to add a passkey." });
  const open = vi.fn().mockResolvedValue(reply({ options: { challenge: "AQID", rp: { name: "S" }, user: { id: "BAU", name: "a", displayName: "a" }, pubKeyCredParams: [] } }));
  create.mockRejectedValue(new DOMException("closed", "AbortError"));
  expect(await addPasskey(undefined, open)).toEqual({ ok: false, cancelled: true });
  expect(open).toHaveBeenCalledTimes(1);
});

it("lists and removes with the cookie", async () => {
  const fetchImpl = vi.fn().mockResolvedValueOnce(reply({ passkeys: [], canAdd: true })).mockResolvedValueOnce(reply({ removed: true }));
  expect(await listPasskeys(fetchImpl)).toEqual({ ok: true, value: { passkeys: [], canAdd: true } });
  expect(await removePasskey("a/b", fetchImpl)).toEqual({ ok: true });
  expect(fetchImpl.mock.calls[1]![0]).toBe("/api/auth/passkeys/a%2Fb");
  expect(fetchImpl.mock.calls[1]![1]).toMatchObject({ method: "DELETE", credentials: "same-origin" });
});
