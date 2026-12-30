import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { isSkillName, parseSkillMd } from "../../shared/skill-md.ts";
import { redactSecretsInText } from "../../shared/redact.ts";
import type { SkillFinding, WorkshopEntry } from "../../shared/skill-workshop.ts";
import { writeFileAtomic } from "../atomic.ts";
import { directoryEntryState, entryPresence, readRegularFile, referenceLimitError, STAGED_SKILL_FILE_MAX_BYTES } from "../skill-storage.ts";
import { LONG_SKILL_CHARS, relatedSkills } from "./maintenance.ts";

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_HISTORY = 10;
const MAX_EVENTS = 128;
const UNUSED_MS = 30 * 86_400_000;
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const skillName = z.string().refine(isSkillName);
const count = z.number().int().nonnegative();
const snapshotSchema = z.object({
  name: skillName, sha256: digest, skillMd: z.string(), enabled: z.boolean(), shared: z.boolean(),
  references: z.array(z.object({ path: z.string(), content: z.string() })),
}).refine((skill) => {
  const parsed = parseSkillMd(skill.skillMd);
  return !("error" in parsed) && parsed.name === skill.name
    && hash(skill.skillMd) === skill.sha256 && Buffer.byteLength(skill.skillMd) <= STAGED_SKILL_FILE_MAX_BYTES
    && !referenceLimitError(skill.references);
});
export type Snapshot = z.infer<typeof snapshotSchema>;

export const version = (s?: Snapshot) => s ? hash(JSON.stringify([s.sha256, s.references, s.enabled, s.shared])) : "";

export const ratingClaim = (eventId: string, revision: string, context: string) => hash(JSON.stringify([eventId, revision, context]));

const versionSchema = z.object({
  id: z.string().uuid(), at: count, archived: z.boolean(), skill: snapshotSchema,
});
const usageSchema = z.object({
  sha256: digest, calls: count, passed: count, failed: count,
  lastUsed: count.optional(), recent: z.array(digest).max(MAX_EVENTS),
});
const rowSchema = z.object({
  name: skillName, locked: z.boolean(), pinned: z.boolean(), archivedId: z.string().uuid().optional(),
  history: z.array(versionSchema).max(MAX_HISTORY),
  usage: z.array(usageSchema).max(MAX_HISTORY),
  projected: z.array(digest).optional(),
  pending: digest.optional(),
}).refine((row) => row.history.every((v) => v.skill.name === row.name)
  && (!row.archivedId || row.history.some((v) => v.archived && v.id === row.archivedId)));
const schema = z.object({ format: z.literal(1), rows: z.array(rowSchema).max(500) })
  .refine(({ rows }) => new Set(rows.map((row) => row.name)).size === rows.length);
type State = z.infer<typeof schema>;
type Row = z.infer<typeof rowSchema>;

function trimHistory(row: Row, keep?: string): boolean {
  const i = row.history.findLastIndex((v) => v.id !== keep && v.id !== row.archivedId);
  if (i < 0) return false;
  row.history.splice(i, 1);
  return true;
}

function encode(state: State, keep?: string): string {
  let text = JSON.stringify(state);
  while (Buffer.byteLength(text) > MAX_BYTES) {
    const rows = state.rows.filter((row) => row.history.some((v) => v.id !== keep && v.id !== row.archivedId));
    rows.sort((a, b) => a.history.at(-1)!.at - b.history.at(-1)!.at);
    if (!rows[0] || !trimHistory(rows[0], keep)) throw new Error("Skill history is full. Restore an archived skill first.");
    text = JSON.stringify(state);
  }
  return text;
}

export function createLedger(root: string, now: () => number = Date.now) {
  const file = (botId: string) => {
    if (!botId.trim()) throw new Error("Missing bot.");
    return join(root, "skill-ledger-" + hash(botId) + ".json");
  };

  function load(botId: string): State {
    const path = file(botId);
    if (directoryEntryState(root) === "unsafe") throw new Error("Cannot open skill history.");
    if (entryPresence(path) === "missing") return { format: 1, rows: [] };
    try {
      const text = readRegularFile(path, MAX_BYTES);
      if (text) {
        const result = schema.safeParse(JSON.parse(text));
        if (result.success) return result.data;
      }
    } catch {}
    throw new Error("Cannot read skill history. Restore the original file.");
  }

  function save(botId: string, state: State, keep?: string) {
    const text = encode(state, keep);
    if (!schema.safeParse(state).success) throw new Error("Skill history is invalid or full.");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (directoryEntryState(root) !== "directory") throw new Error("Cannot save skill history.");
    writeFileAtomic(file(botId), text, { mode: 0o600 });
  }

  function ensure(state: State, name: string): Row {
    if (!isSkillName(name)) throw new Error("Invalid skill name.");
    const current = state.rows.find((item) => item.name === name);
    if (current) return current;
    const row: Row = { name, pinned: false, locked: false, history: [], usage: [] };
    state.rows.push(row);
    return row;
  }

  return {
    setFlag(botId: string, name: string, flag: "locked" | "pinned", value: boolean) {
      const state = load(botId);
      ensure(state, name)[flag] = value;
      save(botId, state);
    },
    locked(botId: string, name: string) {
      return load(botId).rows.some((row) => row.name === name && row.locked);
    },
    archived(botId: string, name: string) {
      return load(botId).rows.some((row) => row.name === name && row.archivedId);
    },
    lockedNames(botId: string): ReadonlySet<string> {
      return new Set(load(botId).rows.filter((row) => row.locked).map((row) => row.name));
    },
    snapshot(botId: string, skill: Snapshot, archived: boolean): string {
      const state = load(botId);
      const parsed = snapshotSchema.safeParse(skill);
      if (!parsed.success || [skill.skillMd, ...skill.references.map((file) => file.content)]
        .some((text) => redactSecretsInText(text) !== text)) {
        throw new Error("Cannot save this skill version. Check its contents first.");
      }
      const row = ensure(state, skill.name);
      if (archived && (row.locked || row.pinned || skill.shared)) throw new Error("This skill cannot be archived.");
      const id = randomUUID();
      row.history.unshift({ id, at: now(), skill: parsed.data, archived });
      if (archived) row.archivedId = id;
      if (row.history.length > MAX_HISTORY) trimHistory(row, id);
      save(botId, state, id);
      return id;
    },
    get(botId: string, name: string, id: string): Snapshot | undefined {
      return load(botId).rows.find((row) => row.name === name)?.history.find((v) => v.id === id)?.skill;
    },
    clearArchive(botId: string, name: string) {
      const state = load(botId);
      const row = state.rows.find((item) => item.name === name);
      if (!row?.archivedId) return;
      delete row.archivedId;
      save(botId, state);
    },
    pending(botId: string, name: string, eventId: string, revision: string, context: string): boolean {
      return load(botId).rows.find((row) => row.name === name)?.pending === ratingClaim(eventId, revision, context);
    },
    record(botId: string, name: string, sha256: string, result: "call" | "passed" | "failed", eventId: string, context: string | null = "") {
      if (!eventId.trim() || !digest.safeParse(sha256).success) throw new Error("Missing skill evidence.");
      const state = load(botId);
      const row = ensure(state, name);
      const usage = row.usage.find((item) => item.sha256 === sha256)
        ?? { sha256, calls: 0, passed: 0, failed: 0, recent: [] as string[], lastUsed: undefined };
      const event = hash((result === "call" ? "call:" : "outcome:") + eventId);
      const claim = context === null ? null : ratingClaim(eventId, sha256, context);
      if (usage.recent.includes(event) || (result === "call" ? row.projected?.includes(event) : row.pending !== claim)) return false;
      usage.recent.unshift(event);
      usage.recent = usage.recent.slice(0, MAX_EVENTS);
      if (result === "call") {
        // Receipt retries can outlive both the recent-event window and a revision's usage history.
        (row.projected ??= []).push(event);
        if (claim) row.pending = claim;
        usage.calls++;
        usage.lastUsed = now();
      } else {
        delete row.pending;
        usage[result]++;
      }
      row.usage = [usage, ...row.usage.filter((item) => item !== usage)].slice(0, MAX_HISTORY);
      save(botId, state);
      return true;
    },
    entries(botId: string, skills: Snapshot[], scheduled: ReadonlySet<string>,
      rateable?: (skill: Snapshot, pending: string) => boolean): WorkshopEntry[] {
      const state = load(botId);
      const rows = new Map(state.rows.map((row) => [row.name, row]));
      const live = new Map(skills.map((skill) => [skill.name, skill]));
      const related = relatedSkills(skills);
      const visible = [...skills];
      for (const row of rows.values()) {
        const archive = row.history.find((v) => v.id === row.archivedId);
        if (archive && !live.has(row.name)) visible.push(archive.skill);
      }
      return visible.map((skill) => {
        const { name, sha256, shared } = skill;
        const row = rows.get(name);
        const key = version(skill);
        const usage = row?.usage.find((item) => item.sha256 === key);
        // Older ledgers identified only SKILL.md. Preserve those counts for history, never for rating or sharing.
        const legacy = row?.usage.find((item) => item.sha256 === sha256);
        const archived = !live.has(name);
        const pinned = row?.pinned ?? false;
        const locked = row?.locked ?? false;
        const findings: SkillFinding[] = [];
        const match = related.get(name);
        if (skill.skillMd.length > LONG_SKILL_CHARS) findings.push("oversized");
        if (match?.duplicate) findings.push("duplicate");
        if (match?.conflict) findings.push("conflict");
        if (scheduled.has(name)) findings.push("scheduled");
        if (usage?.lastUsed === undefined) findings.push("unknown");
        else if (!archived && !pinned && !locked && !scheduled.has(name) && now() - usage.lastUsed >= UNUSED_MS) findings.push("unused");
        return {
          name, sha256, shared, archived, pinned, locked, findings,
          ...(rateable && { canRate: Boolean(!archived && row?.pending && rateable(skill, row.pending)) }),
          ...(match && { related: [...match.names].sort() }),
          calls: usage?.calls ?? 0, passed: usage?.passed ?? 0, failed: usage?.failed ?? 0,
          lastUsed: usage?.lastUsed,
          ...(legacy && { legacyUsage: {
            calls: legacy.calls, passed: legacy.passed, failed: legacy.failed, lastUsed: legacy.lastUsed,
          } }),
          history: row?.history.map((v) => ({ id: v.id, archived: v.archived, at: v.at, sha256: v.skill.sha256 })) ?? [],
        };
      });
    },
    dropSkill(botId: string, name: string) {
      const state = load(botId);
      const rows = state.rows.filter((row) => row.name !== name);
      if (rows.length !== state.rows.length) save(botId, { format: 1, rows });
    },
    dropBot(botId: string) {
      if (directoryEntryState(root) === "unsafe") throw new Error("Cannot remove skill history.");
      try {
        unlinkSync(file(botId));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    },
  };
}
