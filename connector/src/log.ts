// One line per event on stdout (docker logs). Every secret the connector holds is registered here and replaced in any
// text that would carry it, so a value never reaches a log, an Admin reply, the audit log or a status file.
import { HOME_SECRET_ENV } from "./settings.ts";

const MIN_SECRET_LENGTH = 8;
const CREDENTIAL_NAME = /(?:SECRET|TOKEN|GRANT|KEY|PASSWORD)$/;

const secrets = new Set<string>();
let pattern: RegExp | null = null;

function encodedForms(value: string): string[] {
  const forms = [value, JSON.stringify(value).slice(1, -1)];
  try {
    forms.push(encodeURIComponent(value));
  } catch (error) {
    if (!(error instanceof URIError)) throw error;
  }
  return forms;
}

export function registerSecret(value: unknown): void {
  if (typeof value !== "string" || value.length < MIN_SECRET_LENGTH) return;
  let grew = false;
  for (const form of encodedForms(value)) {
    if (form.length < MIN_SECRET_LENGTH || secrets.has(form)) continue;
    secrets.add(form);
    grew = true;
  }
  if (grew) pattern = null;
}

/** Registers the values of the home's environment that are secrets: the names in HOME_SECRET_ENV, and any name that ends like one. */
export function registerHomeSecrets(env: Record<string, string> | null | undefined): void {
  if (!env) return;
  for (const name of HOME_SECRET_ENV) registerSecret(env[name]);
  for (const [name, value] of Object.entries(env)) if (CREDENTIAL_NAME.test(name)) registerSecret(value);
}

/** Forgets every secret; for tests, which share one process. */
export function forgetSecrets(): void {
  secrets.clear();
  pattern = null;
}

function secretPattern(): RegExp | null {
  if (secrets.size === 0) return null;
  pattern ??= new RegExp(
    [...secrets].sort((a, b) => b.length - a.length).map((secret) => secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"),
    "g",
  );
  return pattern;
}

export function redact(text: string): string {
  const found = secretPattern();
  return found ? text.replace(found, "[secret]") : text;
}

/** JSON of `value` with each string value redacted, so the result stays valid JSON. */
export function redactJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => (typeof item === "string" ? redact(item) : item));
}

export type Log = (line: string) => void;

export const log: Log = (line) => {
  process.stdout.write(`${new Date().toISOString()} ${redact(line)}\n`);
};

export function errorText(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error));
}
