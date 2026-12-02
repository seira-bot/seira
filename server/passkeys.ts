// Passkeys of the people who sign in by email: public keys only, never a private key or a secret.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { normalizeAccountEmail } from "../electron/control-plane-client.mjs";
import { writeFileAtomic } from "./atomic.ts";
import { ensurePrivateDir } from "./data-dir.ts";

export const PASSKEYS_FILE = "passkeys.json";
export const MAX_PASSKEYS_PER_PERSON = 10;

const credentialSchema = z.object({
  id: z.string().min(1).max(1400),
  publicKey: z.string().min(1).max(4096),
  alg: z.number().int(),
  rpId: z.string().min(1).max(253),
  signCount: z.number().int().min(0),
  backupEligible: z.boolean(),
  backedUp: z.boolean(),
  transports: z.array(z.string().max(32)).max(8),
  name: z.string().max(64),
  userId: z.string().max(256),
  createdAt: z.number(),
  lastUsedAt: z.number().nullable(),
});

const fileSchema = z.object({
  version: z.literal(1),
  people: z.record(z.string(), z.object({ handle: z.string().min(1).max(128), credentials: z.array(credentialSchema).max(MAX_PASSKEYS_PER_PERSON) })),
});

export type Passkey = z.infer<typeof credentialSchema>;
type People = z.infer<typeof fileSchema>["people"];

export interface PasskeyStoreOptions {
  dataDir: string;
  now?: () => number;
}

export type PasskeyAdd = { ok: true } | { ok: false; reason: "limit" | "duplicate" | "email" };

export interface PasskeyStore {
  handleFor(email: string): string | null;
  list(email: string): Passkey[];
  count(email: string): number;
  allIds(email: string): string[];
  find(credentialId: string): { email: string; handle: string; credential: Passkey } | undefined;
  add(email: string, credential: Passkey): PasskeyAdd;
  touch(credentialId: string, update: { signCount: number; backedUp: boolean; at?: number }): void;
  remove(email: string, credentialId: string): boolean;
  forget(emails: Iterable<string>): void;
}

export function createPasskeyStore(options: PasskeyStoreOptions): PasskeyStore {
  const file = join(options.dataDir, PASSKEYS_FILE);
  const now = options.now ?? Date.now;
  let people: People = {};
  let damagedText: string | null = null;

  if (existsSync(file)) {
    let text = "";
    try {
      text = readFileSync(file, "utf8");
      const parsed = fileSchema.safeParse(JSON.parse(text));
      if (parsed.success) people = parsed.data.people;
      else damagedText = text;
    } catch {
      damagedText = text || null;
      console.error("The passkey file could not be read. Nobody can sign in with a passkey until a new one is added.");
    }
    if (damagedText !== null) console.error("The passkey file is not valid. Nobody can sign in with a passkey until a new one is added; the old file is kept.");
  }

  const save = () => {
    ensurePrivateDir(options.dataDir);
    if (damagedText !== null) {
      writeFileAtomic(`${file}.damaged-${now()}`, damagedText, { mode: 0o600 });
      damagedText = null;
    }
    writeFileAtomic(file, `${JSON.stringify({ version: 1, people }, null, 2)}\n`, { mode: 0o600 });
  };

  const person = (email: string) => {
    const address = normalizeAccountEmail(email);
    return address ? { address, entry: people[address] } : null;
  };

  const find = (credentialId: string) => {
    for (const [email, entry] of Object.entries(people)) {
      const credential = entry.credentials.find((candidate) => candidate.id === credentialId);
      if (credential) return { email, handle: entry.handle, credential };
    }
    return undefined;
  };

  return {
    handleFor(email) {
      const found = person(email);
      if (!found) return null;
      if (found.entry) return found.entry.handle;
      const handle = randomBytes(32).toString("base64url");
      people[found.address] = { handle, credentials: [] };
      try {
        save();
      } catch (error) {
        delete people[found.address];
        throw error;
      }
      return handle;
    },
    list: (email) => [...(person(email)?.entry?.credentials ?? [])],
    count: (email) => person(email)?.entry?.credentials.length ?? 0,
    allIds: (email) => (person(email)?.entry?.credentials ?? []).map((credential) => credential.id),
    find,
    add(email, credential) {
      const found = person(email);
      if (!found) return { ok: false, reason: "email" };
      if (find(credential.id)) return { ok: false, reason: "duplicate" };
      const entry = found.entry ?? { handle: randomBytes(32).toString("base64url"), credentials: [] };
      if (entry.credentials.length >= MAX_PASSKEYS_PER_PERSON) return { ok: false, reason: "limit" };
      const before = people[found.address];
      people[found.address] = { handle: entry.handle, credentials: [...entry.credentials, credential] };
      try {
        save();
      } catch (error) {
        if (before) people[found.address] = before;
        else delete people[found.address];
        throw error;
      }
      return { ok: true };
    },
    touch(credentialId, update) {
      const found = find(credentialId);
      if (!found) return;
      const entry = people[found.email]!;
      const previous = entry.credentials;
      entry.credentials = previous.map((credential) => (credential.id === credentialId
        ? { ...credential, signCount: update.signCount, backedUp: update.backedUp, lastUsedAt: update.at ?? now() }
        : credential));
      try {
        save();
      } catch (error) {
        entry.credentials = previous;
        console.error(`could not save a passkey's last use: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    remove(email, credentialId) {
      const found = person(email);
      const entry = found?.entry;
      if (!found || !entry || !entry.credentials.some((credential) => credential.id === credentialId)) return false;
      const previous = entry.credentials;
      entry.credentials = previous.filter((credential) => credential.id !== credentialId);
      try {
        save();
      } catch (error) {
        entry.credentials = previous;
        throw error;
      }
      return true;
    },
    forget(emails) {
      const gone = [...emails].map((email) => normalizeAccountEmail(email)).filter((address) => address !== "" && people[address] !== undefined);
      if (!gone.length) return;
      people = Object.fromEntries(Object.entries(people).filter(([address]) => !gone.includes(address)));
      try {
        save();
      } catch (error) {
        console.error(`could not save the removal of passkeys: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  };
}
