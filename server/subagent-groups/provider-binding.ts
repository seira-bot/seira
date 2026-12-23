// Ties a task to the endpoint and the account that its AI provider had when the person approved it.
import { randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { z } from "zod";

import type { ModelSelection, ProviderInstance } from "../contracts.ts";

/** Random ids that this server gives the endpoint and the account of a provider, and replaces when it sees another one.
 * Security invariant: they say nothing about either, so a plan and its digest can hold them. */
export const bindingSchema = z.object({ endpoint: z.string().uuid(), account: z.string().uuid() }).strict();
export type ProviderBinding = z.infer<typeof bindingSchema>;

/** Security invariant: an endpoint or an account can hold a key, so only a slow, salted hash of it is stored. */
const sealSchema = z.object({ id: z.string().uuid(), salt: z.string().min(1), hash: z.string().min(1) }).strict();
type Seal = z.infer<typeof sealSchema>;
const recordSchema = z.object({ endpoint: sealSchema, account: sealSchema }).strict();
export type ProviderRecord = z.infer<typeof recordSchema>;

export const PROVIDER_SCHEMA = `
  CREATE TABLE IF NOT EXISTS subagent_group_providers (
    instance_id TEXT NOT NULL,
    model TEXT NOT NULL,
    json TEXT NOT NULL,
    PRIMARY KEY (instance_id, model)
  );
`;

type Route = Pick<ModelSelection, "instanceId" | "model">;

/** What each provider was when a group last asked. One provider can reach another endpoint for another model. */
export interface ProviderRecords {
  /** Undefined too for a row that cannot be read: its provider then counts as another one. */
  get(route: Route): ProviderRecord | undefined;
  set(route: Route, record: ProviderRecord): void;
  clear(): void;
}

export function providerRecords(db: DatabaseSync): ProviderRecords {
  const get = db.prepare("SELECT json FROM subagent_group_providers WHERE instance_id = ? AND model = ?");
  const set = db.prepare("INSERT INTO subagent_group_providers (instance_id, model, json) VALUES (?, ?, ?) ON CONFLICT (instance_id, model) DO UPDATE SET json = excluded.json");
  return {
    get({ instanceId, model }) {
      const row = get.get(instanceId, model);
      try { return row && recordSchema.parse(JSON.parse(String(row.json))); } catch { return undefined; }
    },
    set({ instanceId, model }, record) { set.run(instanceId, model, JSON.stringify(record)); },
    clear: () => { db.exec("DELETE FROM subagent_group_providers"); },
  };
}

const HASH_BYTES = 32;
const slowHash = promisify<string, Buffer, number, Buffer>(scrypt);

async function sealOf(value: string, before: Seal | undefined): Promise<Seal> {
  if (before) {
    const stored = Buffer.from(before.hash, "base64"), now = await slowHash(value, Buffer.from(before.salt, "base64"), HASH_BYTES);
    if (stored.length === now.length && timingSafeEqual(stored, now)) return before;
  }
  const salt = randomBytes(16);
  return { id: randomUUID(), salt: salt.toString("base64"), hash: (await slowHash(value, salt, HASH_BYTES)).toString("base64") };
}

/** The provider that was asked, and what it reaches now. */
export interface BoundProvider { instance: ProviderInstance; binding: ProviderBinding }

export interface ProviderBinder {
  /** Null when the provider is gone, was replaced meanwhile, or cannot say for certain what it reaches and as whom. */
  bind(route: Route, cwd?: string): Promise<BoundProvider | null>;
}

export function createProviderBinder(records: ProviderRecords, registry: { get(instanceId: string): ProviderInstance | null }, log: (line: string) => void): ProviderBinder {
  // One at a time for each provider: two that see different accounts would each store their own.
  const last = new Map<string, Promise<unknown>>();

  async function look(route: Route, cwd: string | undefined): Promise<BoundProvider | null> {
    const instance = registry.get(route.instanceId);
    const identity = await instance?.identity?.({ model: route.model, ...(cwd === undefined ? {} : { cwd }) });
    if (!instance || !identity) return null;
    const before = records.get(route);
    const now: ProviderRecord = { endpoint: await sealOf(identity.endpoint, before?.endpoint), account: await sealOf(identity.account, before?.account) };
    if (now.endpoint !== before?.endpoint || now.account !== before?.account) records.set(route, now);
    return registry.get(route.instanceId) === instance ? { instance, binding: { endpoint: now.endpoint.id, account: now.account.id } } : null;
  }

  return {
    bind(route, cwd) {
      const next = (last.get(route.instanceId) ?? Promise.resolve()).then(() => look(route, cwd)).catch((error: unknown) => {
        // The message could quote a config file, and with it a key.
        log(`the endpoint and account of ${route.instanceId} could not be read (${error instanceof Error ? error.name : "error"})`);
        return null;
      });
      last.set(route.instanceId, next);
      return next;
    },
  };
}
