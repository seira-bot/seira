import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import type { InstanceConfig, InstanceConfigMap } from "./contracts.ts";
import { macAppStore, STORE_OPENCODE_URL } from "./mac-app-store.ts";
import { endpointBaseUrl } from "./openai-compat-endpoints.ts";

export const MODEL_CONSENT_REQUIRED = "Allow this provider to receive your messages in Settings before you use it.";

export function safeModelUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string" || /[?#]/.test(raw)) return undefined;
  const base = endpointBaseUrl(raw);
  if (!base) return undefined;
  const { protocol, hostname } = new URL(base);
  return protocol === "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(hostname) ? base : undefined;
}

export function modelConsentUrl(entry?: InstanceConfig): string | undefined {
  if (entry?.driver === "opencodeGo" && macAppStore()) return STORE_OPENCODE_URL;
  if (entry?.driver !== "openai-compat") return undefined;
  return safeModelUrl((entry.config as { url?: unknown } | undefined)?.url);
}

const consentFile = () => join(DATA_DIR, "model-consent.json");
const digest = (url: string) => createHash("sha256").update(url).digest("hex");

function readGrants(): Map<string, string> {
  try {
    const raw: unknown = JSON.parse(readFileSync(consentFile(), "utf8"));
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      return new Map(Object.entries(raw).filter(([, hash]) => typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash)));
    }
  } catch {
    // Missing or unreadable consent never permits a request.
  }
  return new Map();
}

function saveGrants(grants: Map<string, string>): void {
  writeFileAtomic(consentFile(), JSON.stringify(Object.fromEntries(grants)), { mode: 0o600 });
}

export function setModelConsent(id: string, url: string | null): void {
  const grants = readGrants();
  if (url === null) grants.delete(id);
  else grants.set(id, digest(url));
  saveGrants(grants);
}

export function modelConsentStatus(configs: InstanceConfigMap): Record<string, string> {
  const grants = readGrants();
  return Object.fromEntries(Object.entries(configs).flatMap(([id, config]) => {
    const url = modelConsentUrl(config);
    return url && grants.get(id) === digest(url) ? [[id, url]] : [];
  }));
}

export function forgetChangedRecipients(configs: InstanceConfigMap): void {
  const grants = readGrants();
  const before = grants.size;
  for (const [id, hash] of grants) {
    const url = modelConsentUrl(configs[id]);
    if (!url || hash !== digest(url)) grants.delete(id);
  }
  if (grants.size !== before) saveGrants(grants);
}

export function modelConsentGranted(id: string, apiUrl: string): boolean {
  if (!macAppStore()) return true;
  const url = safeModelUrl(apiUrl);
  return Boolean(url && readGrants().get(id) === digest(url));
}

export function requireModelConsent(id: string, apiUrl: string): void {
  if (!modelConsentGranted(id, apiUrl)) throw new Error(MODEL_CONSENT_REQUIRED);
}
