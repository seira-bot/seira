import { redactSecretsInText } from "../../shared/redact.ts";

/** How much of an engine's stderr an early-exit error shows. The cause (a missing module, a refused flag) is in the first
 * lines, ahead of a stack of about 500 characters, so 300 cut it off. */
export const ENGINE_STDERR_SHOWN = 2000;

/** The tail of an engine's stderr for an error the person reads, with secrets masked. Security: the text is masked before
 * it is cut, so a key that the cut would split is still found whole. */
export function engineStderrTail(stderr: string, shown = ENGINE_STDERR_SHOWN): string {
  return redactSecretsInText(stderr.trim()).slice(-shown);
}

/** The error of an engine that exits before its result: `claude exited 1 before result: <stderr tail>`. */
export function engineExitMessage(name: string, code: number | null, stderr: string, shown = ENGINE_STDERR_SHOWN): string {
  const tail = engineStderrTail(stderr, shown);
  return `${name} exited ${code} before result${tail ? `: ${tail}` : ""}`;
}
