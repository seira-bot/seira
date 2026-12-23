import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import type { ModelGrant } from "./plan.ts";

/** What a person may save: a provider with one of its models, or without a model all of them. */
export const grantsSchema = z.array(z.object({ instanceId: z.string().min(1).max(200), model: z.string().min(1).max(500).optional() }).strict()).max(200);

export const GRANT_SCHEMA = `
  CREATE TABLE IF NOT EXISTS subagent_group_grants (
    person TEXT PRIMARY KEY,
    json TEXT NOT NULL
  );
`;

/** The AI providers and models that each person allows for groups. Security invariant: only the person's own action sets them. */
export interface GroupGrants {
  /** Empty for a person who allowed nothing, and for a row that cannot be read. */
  get(person: string): ModelGrant[];
  set(person: string, models: z.infer<typeof grantsSchema>): void;
  forget(person: string): void;
  people(): string[];
  /** Forgets everyone's choice, and who they were. */
  clear(): void;
  /** Whom the keys stood for when the choices were made. Undefined when nobody noted it. */
  madeFor(): string | undefined;
  noteMadeFor(who: string): void;
}

/** The row that notes whom the keys stand for. No person has this key. */
const MADE_FOR = "";

export function groupGrants(db: DatabaseSync): GroupGrants {
  const rows = {
    get: db.prepare("SELECT json FROM subagent_group_grants WHERE person = ?"),
    set: db.prepare("INSERT INTO subagent_group_grants (person, json) VALUES (?, ?) ON CONFLICT (person) DO UPDATE SET json = excluded.json"),
    forget: db.prepare("DELETE FROM subagent_group_grants WHERE person = ?"),
    people: db.prepare("SELECT person FROM subagent_group_grants WHERE person <> '' ORDER BY person"),
  };
  return {
    get(person) {
      const row = rows.get.get(person);
      if (!row) return [];
      try { return grantsSchema.parse(JSON.parse(String(row.json))); } catch { return []; }
    },
    set(person, models) {
      if (models.length) rows.set.run(person, JSON.stringify(grantsSchema.parse(models)));
      else rows.forget.run(person);
    },
    forget: (person) => { rows.forget.run(person); },
    people: () => rows.people.all().map((row) => String(row.person)),
    clear: () => { db.exec("DELETE FROM subagent_group_grants"); },
    madeFor() { const row = rows.get.get(MADE_FOR); return row && String(row.json); },
    noteMadeFor: (who) => { rows.set.run(MADE_FOR, who); },
  };
}
