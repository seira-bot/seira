import { isSecretName, redactSecretsInText } from "./redact.ts";
import { WORKFLOW_STEP_OUTPUT_CHARS } from "./workflows.ts";

const MAX_DEPTH = 64;
const bounded = (text: string) => text.length > WORKFLOW_STEP_OUTPUT_CHARS ? null : text;

/** The preview and the runner use the same redacted input. Reject invalid data instead of truncating a decision field. */
export function workflowInputText(input: unknown): string | null {
  let data = input;
  if (typeof input === "string") {
    if (bounded(input) === null) return null;
    try {
      data = JSON.parse(input);
    } catch {
      return bounded(redactSecretsInText(input));
    }
  }
  const depths = new WeakMap<object, number>();
  function clean(this: Record<string, unknown>, key: string, value: unknown): unknown {
    if (isSecretName(key) || (key === "value" && typeof this.name === "string" && isSecretName(this.name))) return "[redacted]";
    if (typeof value === "string") return redactSecretsInText(value);
    if (value === null || typeof value === "boolean" || Number.isFinite(value)) return value;
    const depth = (depths.get(this) ?? 0) + 1;
    if (typeof value !== "object" || depth > MAX_DEPTH) throw new Error("Invalid workflow input.");
    depths.set(value, depth);
    return value;
  }
  try {
    return bounded(JSON.stringify(data, clean));
  } catch {
    return null;
  }
}
