import { isPublicError } from "../public-error.ts";

/** What the system said, without the file that it names; null for every other error. */
export function systemReason(error: unknown): string | null {
  const code = (error as NodeJS.ErrnoException | null)?.code ?? /\b(E[A-Z0-9]{2,}):/u.exec(error instanceof Error ? error.message : "")?.[1];
  return code === "ENOSPC" ? "the disk is full" : typeof code === "string" ? `the system answered ${code}` : null;
}

/** Why a step of the copy failed, for the log. Words that may name a file stay out: only the owner's view shows them. */
export const reasonFor = (error: unknown): string => systemReason(error) ?? (isPublicError(error) ? error.message : "the clone's view says why");
