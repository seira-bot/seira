import { ERROR_CODE_BY_KEY, type ErrorCode } from "../shared/error-codes.ts";

/** The code of a failure that carries an `errorKey`. It comes from the table and never from the value itself, so text
 * that a remote service or a library put on an error cannot reach the log through it. */
export function loggedCode(failure: unknown): ErrorCode | undefined {
  const { errorKey } = Object(failure) as { errorKey?: unknown };
  return typeof errorKey === "string" && Object.hasOwn(ERROR_CODE_BY_KEY, errorKey) ? ERROR_CODE_BY_KEY[errorKey as keyof typeof ERROR_CODE_BY_KEY] : undefined;
}

/** A log line that starts with the code of its failure, so an admin finds it by the code a person was shown. The caller
 * removes secrets from `line`; the code adds no parameter, path or user text. */
export function withLogCode(code: ErrorCode | undefined, line: string): string {
  return code ? `[${code}] ${line}` : line;
}
