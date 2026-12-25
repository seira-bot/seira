import type { ImportErrorCode } from "./ai-import/api.ts";
import { ERROR_CODE_BY_FAILURE, type ErrorCode } from "./error-codes.ts";
import type { GrokImportErrorCode } from "./grok-import.ts";
import type { PackageFormatErrorCode } from "./package-format.ts";

/** Why a package that was read could not be added (server/package-import.ts). */
export type PackageImportErrorCode = "no_bots" | "invalid_package" | "too_many_bots";

/** Why a template could not be shared, or read from a folder, the team's library or GitHub. */
export type TemplateFailureKind = "deleted" | "folder_gone" | "folder_unreadable" | "secret" | "library_full" | "bad_link" | "not_found" | "github_no_write" | "github_unreachable";

/** The `SEI-` code of a template that could not be shared or read. */
export const templateFailureCode = (kind: TemplateFailureKind): ErrorCode => ERROR_CODE_BY_FAILURE[`template.${kind}`].code;

/** What a failed GitHub request means for a template, by the status of the refusal. */
export const githubTemplateFailure = (status: number): TemplateFailureKind =>
  status === 404 ? "not_found" : status === 403 || status === 409 ? "github_no_write" : status >= 500 ? "github_unreachable" : "bad_link";

/** The `SEI-` code of a bot or team package that could not be read or added. */
export const packageFailureCode = (kind: PackageFormatErrorCode | PackageImportErrorCode): ErrorCode => ERROR_CODE_BY_FAILURE[`package.${kind}`].code;

/** The `SEI-` code of a Grok Bot export that was refused. */
export const grokFailureCode = (kind: GrokImportErrorCode): ErrorCode => ERROR_CODE_BY_FAILURE[`grok.${kind}`].code;

/** The `SEI-` code of an import from another AI app that stopped. */
export const aiImportFailureCode = (kind: ImportErrorCode): ErrorCode => ERROR_CODE_BY_FAILURE[`import.${kind}`].code;

/** Whether a reply names a reason that an import from another AI app stops for; a request that failed for another reason does not. */
export const isAiImportFailure = (value: unknown): value is ImportErrorCode => typeof value === "string" && Object.hasOwn(ERROR_CODE_BY_FAILURE, `import.${value}`);
