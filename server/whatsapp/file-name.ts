/** The name that a sender gave a file, without a path, bidi controls or control characters. Null when nothing is left. */
export function cleanWhatsAppFileName(name: string | null): string | null {
  return (name ?? "")
    .toWellFormed()
    .split(/[\\/]/u).pop()!
    .replace(/[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu, "")
    .trim() || null;
}
