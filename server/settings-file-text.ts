import { readFileSync, statSync } from "node:fs";

const SETTINGS_FILE_MAX_BYTES = 1024 * 1024;

/** A settings file's text, null when absent, or "unreadable". Security: only a regular file of at most
 * 1 MB is opened, so a FIFO (which would hold the server's one thread), socket or device never is. */
export function settingsFileText(file: string): string | null | "unreadable" {
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > SETTINGS_FILE_MAX_BYTES) return "unreadable";
    return readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? null : "unreadable";
  }
}
