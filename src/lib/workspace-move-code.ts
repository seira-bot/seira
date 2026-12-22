/** What a new server needs to pull one backup from this one. `token` reads that backup and nothing else. */
export interface WorkspaceMoveCode {
  address: string;
  id: string;
  token: string;
  sha256: string;
}

const PREFIX = "seira-move-1.";
const FIELDS = ["address", "id", "token", "sha256"] as const;

/** One line of text to copy by hand from the old server to the new one. */
export function writeMoveCode(code: WorkspaceMoveCode): string {
  const text = JSON.stringify(FIELDS.map((field) => code[field]));
  return PREFIX + btoa(text).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

/** Null for text that is not a whole move code. The server still checks every value. */
export function readMoveCode(text: string): WorkspaceMoveCode | null {
  // A chat or a terminal may break a long line.
  const packed = text.replace(/\s+/gu, "");
  if (!packed.startsWith(PREFIX)) return null;
  try {
    const values: unknown = JSON.parse(atob(packed.slice(PREFIX.length).replaceAll("-", "+").replaceAll("_", "/")));
    if (!Array.isArray(values) || values.length !== FIELDS.length || !values.every((value) => typeof value === "string" && value !== "")) return null;
    const [address, id, token, sha256] = values as string[];
    return { address, id, token, sha256 };
  } catch { return null; }
}

/** A new server accepts only an https address, so a page opened any other way has no address to put in a code. */
export function moveOutAddress(): string | null {
  return typeof window !== "undefined" && window.location.protocol === "https:" ? window.location.origin : null;
}
