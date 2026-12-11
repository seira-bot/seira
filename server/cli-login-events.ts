import { createInterface } from "node:readline/promises";

/** What `seira login --events` talks to: it asks for a code and reads the lines the caller sends back; null is the end of them. */
export interface LoginEvents {
  ask(email: string): void;
  readLine(): Promise<string | null>;
  /** `login --claim`: prints `::seira claim-key KEY` on standard output. */
  claimKey?(key: string): void;
}

const CODE_LINE = /^code ([0-9]{8})$/;
export const CODE_ATTEMPTS = 3;
const CLAIM_LINE = /^claim (\S+)$/;

export async function readCodeLine(events: LoginEvents): Promise<string | null> {
  for (;;) {
    const line = await events.readLine();
    if (line === null) return null;
    const found = CODE_LINE.exec(line.replace(/\r$/, ""));
    if (found) return found[1]!;
  }
}

/** The one `claim TOKEN` line `login --claim` reads, or null when the input ends or the line is not one. The caller checks the token. */
export async function readClaimLine(events: LoginEvents): Promise<string | null> {
  const line = await events.readLine();
  return line === null ? null : (CLAIM_LINE.exec(line.replace(/\r$/, ""))?.[1] ?? "");
}

export function stdinLoginEvents(): LoginEvents & { close(): void } {
  const reader = createInterface({ input: process.stdin });
  const lines = reader[Symbol.asyncIterator]();
  return {
    ask: (email) => console.log(`::seira ask code ${email}`),
    claimKey: (key) => console.log(`::seira claim-key ${key}`),
    readLine: async () => {
      const next = await lines.next();
      return next.done ? null : next.value;
    },
    close: () => reader.close(),
  };
}
