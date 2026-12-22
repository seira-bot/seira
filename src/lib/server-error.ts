import { formatTime } from "@/lib/clock-time";
import { tFromServer } from "@/lib/i18n";
import { ERROR_CODE_FORMAT } from "../../shared/error-codes";
import { ERROR_REF_FORMAT } from "../../shared/error-ref";
import type { ServerTextParams } from "../../shared/server-text";

function textParams(value: unknown): ServerTextParams | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entries = Object.entries(value);
  if (!entries.every(([, param]) => typeof param === "string" || typeof param === "number")) return undefined;
  const params = Object.fromEntries(entries) as ServerTextParams;
  // `until` is a moment the server names; `time` is that moment on this device's clock.
  if (typeof params.until === "number") params.time = formatTime(params.until);
  return params;
}

/** `text` with a well-formed `SEI-` code after it, as every refusal and failed turn shows it; any other value adds nothing. */
export function withCode(text: string, code: unknown): string {
  return typeof code === "string" && ERROR_CODE_FORMAT.test(code) && !text.includes(code) ? `${text} (${code})` : text;
}

/** `text` with a well-formed `ref_` log reference after it; any other value adds nothing. */
function withRef(text: string, ref: unknown): string {
  return typeof ref === "string" && ERROR_REF_FORMAT.test(ref) && !text.includes(ref) ? `${text} (${ref})` : text;
}

/** Only `serverError.*` keys are taken, so a server cannot make the app show any other catalog string. Only a well-formed
 * `SEI-` code and log reference are shown after the sentence, so the server cannot add other text there. */
export function serverErrorText(body: unknown, fallback: string): string {
  const { errorKey, errorParams, errorCode, errorRef } = Object(body) as { errorKey?: unknown; errorParams?: unknown; errorCode?: unknown; errorRef?: unknown };
  const named = typeof errorKey === "string" && errorKey.startsWith("serverError.");
  const text = named ? tFromServer(errorKey, fallback, textParams(errorParams)) : fallback;
  return withRef(withCode(text, errorCode), errorRef);
}

export function isOutsideWorkspaceFailure(code: unknown): boolean {
  return code === "outside_workspace";
}
