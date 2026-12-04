import { serverErrorText } from "./server-error";
import { t } from "./i18n";

export interface PasskeyRow { id: string; name: string; host: string; createdAt: number; lastUsedAt: number | null; synced: boolean }
export interface PasskeyList { passkeys: PasskeyRow[]; canAdd: boolean; reason?: "signInAgain" | "limit" | "notHere" }

export type PasskeyResult<T = null> = { ok: true; value: T } | { ok: false; cancelled: true } | { ok: false; cancelled?: false; error: string };

export function passkeysWorkHere(): boolean {
  return typeof PublicKeyCredential !== "undefined" && typeof window !== "undefined" && window.isSecureContext === true && Boolean(navigator.credentials);
}

export function fromBase64Url(text: string): ArrayBuffer {
  const base64 = text.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(text.length / 4) * 4, "=");
  const raw = atob(base64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes.buffer;
}

export function toBase64Url(buffer: ArrayBuffer): string {
  let raw = "";
  for (const byte of new Uint8Array(buffer)) raw += String.fromCharCode(byte);
  return btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const failed = (): { ok: false; error: string } => ({ ok: false, error: t("serverError.passkey.failed") });

/** The person closed or declined the browser's passkey prompt; the browser gives no other signal. */
const declined = (error: unknown): boolean => error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "AbortError");

async function call<T>(path: string, method: string, body?: Record<string, unknown>, fetchImpl: typeof fetch = fetch): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  let res: Response;
  try {
    res = await fetchImpl(path, { method, credentials: "same-origin", headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  } catch (error) {
    return { ok: false, error: t("pair.unreachable", { error: error instanceof Error ? error.message : String(error) }) };
  }
  const parsed: unknown = await res.json().catch(() => ({}));
  if (res.ok) return { ok: true, value: parsed as T };
  const message = Reflect.get(Object(parsed), "error");
  return { ok: false, error: serverErrorText(parsed, typeof message === "string" ? message : `${res.status} ${res.statusText}`) };
}

interface RequestOptions { challenge: string; rpId: string; timeout?: number }

export async function signInWithPasskey(label?: string, fetchImpl: typeof fetch = fetch): Promise<PasskeyResult> {
  const asked = await call<{ options: RequestOptions }>("/api/auth/passkey/options", "POST", {}, fetchImpl);
  if (!asked.ok) return asked;
  const { options } = asked.value;
  let credential: Credential | null;
  try {
    credential = await navigator.credentials.get({ publicKey: { challenge: fromBase64Url(options.challenge), rpId: options.rpId, timeout: options.timeout, userVerification: "required", allowCredentials: [] } });
  } catch (error) {
    return declined(error) ? { ok: false, cancelled: true } : failed();
  }
  if (!(credential instanceof PublicKeyCredential) || !(credential.response instanceof AuthenticatorAssertionResponse)) return failed();
  const { response } = credential;
  const sent = await call("/api/auth/passkey/verify", "POST", {
    credential: {
      id: credential.id,
      rawId: toBase64Url(credential.rawId),
      type: credential.type,
      response: {
        clientDataJSON: toBase64Url(response.clientDataJSON),
        authenticatorData: toBase64Url(response.authenticatorData),
        signature: toBase64Url(response.signature),
        userHandle: response.userHandle ? toBase64Url(response.userHandle) : null,
      },
    },
    ...(label ? { label } : {}),
  }, fetchImpl);
  return sent.ok ? { ok: true, value: null } : sent;
}

interface CreationOptions {
  challenge: string;
  rp: PublicKeyCredentialRpEntity;
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: PublicKeyCredentialParameters[];
  timeout?: number;
  attestation?: AttestationConveyancePreference;
  authenticatorSelection?: AuthenticatorSelectionCriteria;
  excludeCredentials?: Array<{ type: "public-key"; id: string }>;
}

export async function addPasskey(name?: string, fetchImpl: typeof fetch = fetch): Promise<PasskeyResult<PasskeyRow>> {
  const asked = await call<{ options: CreationOptions }>("/api/auth/passkeys/options", "POST", {}, fetchImpl);
  if (!asked.ok) return asked;
  const { options } = asked.value;
  let credential: Credential | null;
  try {
    credential = await navigator.credentials.create({
      publicKey: {
        ...options,
        challenge: fromBase64Url(options.challenge),
        user: { ...options.user, id: fromBase64Url(options.user.id) },
        excludeCredentials: (options.excludeCredentials ?? []).map((entry) => ({ type: entry.type, id: fromBase64Url(entry.id) })),
      },
    });
  } catch (error) {
    return declined(error) ? { ok: false, cancelled: true } : failed();
  }
  if (!(credential instanceof PublicKeyCredential) || !(credential.response instanceof AuthenticatorAttestationResponse)) return failed();
  const { response } = credential;
  // Chrome 85+, Safari 16+ and Firefox 119+ have these three; an older browser lacks them and the add stops here.
  if (typeof response.getAuthenticatorData !== "function" || typeof response.getPublicKey !== "function" || typeof response.getPublicKeyAlgorithm !== "function") return failed();
  const publicKey = response.getPublicKey();
  if (!publicKey) return failed();
  const sent = await call<{ passkey: PasskeyRow }>("/api/auth/passkeys", "POST", {
    credential: {
      id: credential.id,
      rawId: toBase64Url(credential.rawId),
      type: credential.type,
      response: {
        clientDataJSON: toBase64Url(response.clientDataJSON),
        authenticatorData: toBase64Url(response.getAuthenticatorData()),
        publicKey: toBase64Url(publicKey),
        publicKeyAlgorithm: response.getPublicKeyAlgorithm(),
        transports: typeof response.getTransports === "function" ? response.getTransports() : [],
      },
    },
    ...(name ? { name } : {}),
  }, fetchImpl);
  return sent.ok ? { ok: true, value: sent.value.passkey } : sent;
}

export async function listPasskeys(fetchImpl: typeof fetch = fetch): Promise<{ ok: true; value: PasskeyList } | { ok: false; error: string }> {
  return call<PasskeyList>("/api/auth/passkeys", "GET", undefined, fetchImpl);
}

export async function removePasskey(id: string, fetchImpl: typeof fetch = fetch): Promise<{ ok: true } | { ok: false; error: string }> {
  const removed = await call<{ removed: true }>(`/api/auth/passkeys/${encodeURIComponent(id)}`, "DELETE", undefined, fetchImpl);
  return removed.ok ? { ok: true } : removed;
}
