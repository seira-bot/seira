import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  KNOWLEDGE_REASONS, KNOWLEDGE_SELECTIONS, KNOWLEDGE_SOURCES, KNOWLEDGE_STATUSES,
  type KnowledgeSkill, type KnowledgeTurn,
} from "../shared/knowledge-activity.ts";
import { isSkillName } from "../shared/skill-md.ts";
import type { SkillIdentity } from "./knowledge.ts";
import { readRecentLines } from "./thread-events.ts";

export interface KnowledgeActivityEvent extends KnowledgeSkill, SkillIdentity {
  botId: string;
  threadId: string;
  turnId: string;
  at?: string;
}

type Observation = KnowledgeActivityEvent & { at: string };
type TurnBinding = { turnId: string; providerTurnId: string };
const OBSERVATIONS_PER_THREAD = 2_000;

function isActivityRecord(value: unknown): value is Observation | TurnBinding {
  if (!value || typeof value !== "object") return false;
  if ("providerTurnId" in value) {
    return "turnId" in value && typeof value.turnId === "string" && typeof value.providerTurnId === "string" && value.providerTurnId.length > 0;
  }
  const row = value as Partial<Observation>;
  return typeof row.botId === "string" && typeof row.threadId === "string" && /^[\w-]+$/.test(row.threadId)
    && typeof row.turnId === "string" && row.turnId.length > 0
    && typeof row.id === "string" && row.id.length > 0 && typeof row.revision === "string" && row.revision.length > 0
    && typeof row.at === "string" && Number.isFinite(Date.parse(row.at))
    && typeof row.name === "string" && isSkillName(row.name)
    && row.source !== undefined && KNOWLEDGE_SOURCES.includes(row.source)
    && row.selection !== undefined && KNOWLEDGE_SELECTIONS.includes(row.selection)
    && row.status !== undefined && KNOWLEDGE_STATUSES.includes(row.status)
    && (row.reason === undefined || KNOWLEDGE_REASONS.includes(row.reason));
}

function visibleSkill({ name, source, selection, status, reason }: KnowledgeSkill): KnowledgeSkill {
  return { name, source, selection, status, ...(reason ? { reason } : {}) };
}

export function createKnowledgeActivity(dataDir: string) {
  // Keep identities out of runtime events: those are broadcast, replayed and available in raw history.
  const dir = join(dataDir, "knowledge-activity");
  const file = (threadId: string) => join(dir, `${threadId}.ndjson`);

  // A provider can return its turn ID before or after the first tool call. Null marks a generation already on disk.
  const providerTurns = new Map<string, string | null>();
  function remember(key: string, turnId: string | null) {
    providerTurns.set(key, turnId);
    if (providerTurns.size > OBSERVATIONS_PER_THREAD) providerTurns.delete(providerTurns.keys().next().value!);
  }

  function record(event: KnowledgeActivityEvent) {
    const { botId, threadId, turnId: generation, id, revision, at = new Date().toISOString() } = event;
    const key = `${threadId}:${generation}`;
    const turnId = providerTurns.get(key) ?? generation;
    const row = { botId, threadId, turnId, id, revision, at, ...visibleSkill(event) };
    if (!isActivityRecord(row)) return;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    appendFileSync(file(threadId), `${JSON.stringify(row)}\n`, { mode: 0o600 });
    if (!providerTurns.has(key)) remember(key, null);
  }

  function bindTurn(threadId: string, generation: string, providerTurnId: string) {
    if (generation === providerTurnId || !/^[\w-]+$/.test(threadId)) return;
    const key = `${threadId}:${generation}`;
    const pending = providerTurns.get(key) === null;
    remember(key, providerTurnId);
    if (pending) {
      const binding: TurnBinding = { turnId: generation, providerTurnId };
      try {
        appendFileSync(file(threadId), `${JSON.stringify(binding)}\n`, { mode: 0o600 });
      } catch {
        console.warn("Could not link skill activity to the AI's turn.");
      }
    }
  }

  function read(botId: string, threadIds: readonly string[], limit: number, canInspect: (event: Observation) => boolean): KnowledgeTurn[] {
    const result: KnowledgeTurn[] = [];
    for (const threadId of threadIds) {
      if (!/^[\w-]+$/.test(threadId)) continue;
      const turns = new Map<string, { at: string; skills: Map<string, KnowledgeSkill> }>();
      const { lines } = readRecentLines(file(threadId), OBSERVATIONS_PER_THREAD, isActivityRecord);
      if (!lines.length) continue;
      const bound = new Map<string, string>();
      for (const row of lines) if ("providerTurnId" in row) bound.set(row.turnId, row.providerTurnId);
      for (const event of lines) {
        if ("providerTurnId" in event || event.botId !== botId || event.threadId !== threadId || !canInspect(event)) continue;
        const turnId = bound.get(event.turnId) ?? event.turnId;
        let turn = turns.get(turnId);
        if (!turn) {
          turn = { at: event.at, skills: new Map() };
          turns.set(turnId, turn);
        }
        const key = JSON.stringify([event.id, event.revision]);
        const prior = turn.skills.get(key);
        if (prior?.status === "delivered" || (prior && event.status === "selected")) continue;
        if (prior?.selection === "command" && prior.status !== "selected" && event.selection === "automatic") continue;
        const next = visibleSkill(event);
        if (prior?.selection === "command") next.selection = "command";
        turn.skills.set(key, next);
      }
      for (const [turnId, { at, skills }] of turns) result.push({ threadId, turnId, at, skills: [...skills.values()] });
    }
    result.sort((a, b) => a.at < b.at ? 1 : a.at > b.at ? -1 : 0);
    if (result.length > limit) result.length = limit;
    return result;
  }

  return { record, bindTurn, read };
}
