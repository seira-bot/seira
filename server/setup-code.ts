import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readPairingInput } from "../shared/pairing-code.ts";
import { writeFileAtomic } from "./atomic.ts";
import { ensurePrivateDir } from "./data-dir.ts";
import type { SessionRegistry } from "./sessions.ts";

export const SETUP_CODE_TTL_MS = 30 * 24 * 3_600_000;

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/** Reads SEIRA_SETUP_CODE and removes it from the environment, so no child process inherits it. */
export function takeSetupCode(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env.SEIRA_SETUP_CODE;
  delete env.SEIRA_SETUP_CODE;
  const value = raw?.trim();
  return value ? value : undefined;
}

type UsedRecord = { used: string[] };

function readUsed(file: string): UsedRecord | "unreadable" {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { used: [] } : "unreadable";
  }
  try {
    const parsed: unknown = JSON.parse(text);
    const used = parsed && typeof parsed === "object" ? (parsed as { used?: unknown }).used : undefined;
    return Array.isArray(used) && used.every((entry) => typeof entry === "string") ? { used } : "unreadable";
  } catch {
    return "unreadable";
  }
}

export function openSetupCode(input: {
  raw: string | undefined;
  dataDir: string;
  sessions: Pick<SessionRegistry, "openPairing">;
  host: "server" | "desktop" | "hosted" | "cloud";
  log: (line: string) => void;
  ttlMs?: number;
}): void {
  if (!input.raw) return;
  if (input.host !== "server") {
    const place = input.host === "desktop" ? "the desktop app" : input.host === "hosted" ? "a hosted workspace" : "a Seira Cloud home";
    input.log(`SEIRA_SETUP_CODE is not used in ${place}. The server ignores it.`);
    return;
  }
  const read = readPairingInput(input.raw);
  if (read.kind !== "code") {
    input.log("SEIRA_SETUP_CODE is not a pairing code. Use 12 symbols from 23456789ABCDEFGHJKLMNPQRSTUVWXYZ, for example 7KQ2-M9XD-H4TP.");
    return;
  }
  const hash = sha256(read.code);
  const file = join(input.dataDir, "setup-code.json");
  const record = readUsed(file);
  if (record === "unreadable") {
    input.log("The record of used setup codes cannot be read. The server does not open a setup code.");
    return;
  }
  if (record.used.includes(hash)) {
    input.log("The setup code in SEIRA_SETUP_CODE is already used. To sign in with a setup code again, set a new value and restart the server.");
    return;
  }
  const recordUsed = () => {
    const current = readUsed(file);
    if (current === "unreadable") throw new Error("The record of used setup codes cannot be read.");
    ensurePrivateDir(input.dataDir);
    writeFileAtomic(file, `${JSON.stringify({ used: current.used.includes(hash) ? current.used : [...current.used, hash] })}\n`, { mode: 0o600 });
    input.log("The setup code is used. It is no longer valid.");
  };
  input.sessions.openPairing({ code: read.code, scopes: ["admin", "client"], label: "Setup", ttlMs: input.ttlMs ?? SETUP_CODE_TTL_MS, consumed: recordUsed });
  input.log("The setup code is open. Open the address of this server in a browser and type the code from SEIRA_SETUP_CODE. The code works one time.");
}
