import { existsSync, readFileSync } from "node:fs";

export type ReceivedFrame = { type: string; event?: string; outcome?: string } & Record<string, unknown>;

/** The frames the fake program logged with `--log`. It appends while a test reads, and a new file is empty before its
 * first line, so only lines that have ended count. */
export function receivedFrames(path: string): ReceivedFrame[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").slice(0, -1).map((line) => JSON.parse(line) as ReceivedFrame);
}
