// "Clear everything for this bot": its conversations go as a history clear removes them (clear-history.ts), then its
// memory and skills. The bot stays with its instructions, settings, routines, keys and any other file in its folder,
// which an MCP server or a routine may use.
//
// Security: what goes is named here from the bot's id, never from a path a request or a bot gave. Memory and skills move
// out of the bot's reach in one step without following a link (moveAside), and are deleted there.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

import type { BotCleared, HistoryPreview } from "../shared/storage-report.ts";
import { baseBotId, isLayerId } from "./audience.ts";
import type { createClearHistory, MayClear } from "./clear-history.ts";
import type { MemoryLayerRecords } from "./host/delete-leftovers.ts";
import { moveAside, removeTree } from "./remove-tree.ts";
import { bytesUnder } from "./storage-report.ts";

const ID = /^[\w-]{1,128}$/;
const MEMORY = ["MEMORY.md", "memory"] as const;

export interface ClearBotDeps {
  dataDir: string;
  history: Pick<ReturnType<typeof createClearHistory>, "preview" | "clear">;
  /** Why this bot's memory cannot go now: it works, lives elsewhere, or a backup runs. */
  refusal(botId: string): string | null;
  records: MemoryLayerRecords;
  /** Waits for the journal rows of a layer that are being written. */
  settled(layer: string): Promise<void>;
  /** Empties the bot's skill records; the paths that are free to go then (skills.ts dropSkillRecords). */
  dropSkills(botId: string): string[];
  /** Lets go of what is remembered elsewhere about these layers and the bot's skills: upkeep, reviews, proposals. */
  forget(botId: string, layers: readonly string[]): void;
  warn?(line: string): void;
}

export interface ClearBotRequest {
  botId: string;
  before: number;
  may: MayClear;
  /** Whether this person may remove a memory layer: another person's private notes stay with their conversations. */
  mayLayer(layer: string): boolean;
  /** Marks the change as this person's own (lending-memory.ts trustedWrite). */
  asOwner?<T>(write: () => T): T;
}

export function createClearBot(deps: ClearBotDeps) {
  const data = resolve(deps.dataDir), workspaces = join(data, "workspaces"), aside = join(data, "tmp", "cleared-bots");
  const warn = (what: string, error: unknown) => (deps.warn ?? console.warn)(`clear bot: ${what}: ${error instanceof Error ? error.message : String(error)}`);
  const removing = new Set<string>();

  const layersOf = ({ botId, mayLayer }: Pick<ClearBotRequest, "botId" | "mayLayer">): string[] => {
    let names: string[] = [];
    try { names = readdirSync(workspaces); } catch { /* no bot has a folder yet */ }
    return names.filter((name) => isLayerId(name) && ID.test(name) && baseBotId(name) === botId && mayLayer(name));
  };
  const memoryPaths = (botId: string, layers: readonly string[]) => [
    ...MEMORY.map((name) => join(workspaces, botId, name)),
    ...layers.map((layer) => join(workspaces, layer)),
    ...[botId, ...layers].map((id) => deps.records.journalFile(id)),
  ];

  async function removeAside(name: string): Promise<boolean> {
    if (removing.has(name)) return true;
    removing.add(name);
    try { await removeTree(data, join(aside, name)); return true; } catch (error) { warn("cleared files stayed behind", error); return false; } finally { removing.delete(name); }
  }

  /** Nothing awaits in here, so no turn begins between the first file that goes and the last. */
  function takeAway(request: ClearBotRequest, layers: readonly string[], into: string): boolean {
    let whole = true;
    const attempt = (what: string, step: () => void) => { try { step(); } catch (error) { whole = false; warn(what, error); } };
    const { botId } = request, folder = join(aside, into);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    attempt(`records of ${botId}`, () => deps.forget(botId, [botId, ...layers]));
    const paths = memoryPaths(botId, layers);
    attempt(`skills of ${botId}`, () => { paths.push(...deps.dropSkills(botId)); });
    paths.forEach((path, index) => attempt(`a file of ${botId}`, () => { moveAside(data, path, join(folder, String(index))); }));
    for (const id of [botId, ...layers]) attempt(`the memory index of ${id}`, () => deps.records.forget(id));
    return whole;
  }

  return {
    async preview(request: ClearBotRequest): Promise<HistoryPreview> {
      const { botId, before, may } = request;
      const preview = await deps.history.preview({ botIds: [botId], before, may });
      let own = 0;
      for (const path of [...memoryPaths(botId, layersOf(request)), join(workspaces, botId, "skills")]) own += await bytesUnder(path);
      return { ...preview, bytes: preview.bytes + own };
    },

    /** A refusal that comes up while the conversations go leaves memory and skills whole, and says so. */
    async clear(request: ClearBotRequest): Promise<BotCleared | { refused: string }> {
      const { botId, before, may } = request;
      const refused = ID.test(botId) ? deps.refusal(botId) : "no such bot";
      if (refused) return { refused };
      const history = await deps.history.clear({ botIds: [botId], before, may });
      if (!history) return { refused: "Seira is already clearing chat history. Try again when it finishes." };
      const layers = layersOf(request);
      for (const id of [botId, ...layers]) await deps.settled(id);
      if (deps.refusal(botId)) return { ...history, memory: "kept" };
      let own = 0;
      for (const path of [...memoryPaths(botId, layers), join(workspaces, botId, "skills")]) own += await bytesUnder(path);
      if (deps.refusal(botId)) return { ...history, memory: "kept" };
      const into = randomUUID();
      const take = () => takeAway(request, layers, into);
      const whole = request.asOwner ? request.asOwner(take) : take();
      const gone = await removeAside(into);
      return { ...history, freedBytes: history.freedBytes + (whole && gone ? own : 0), memory: whole && gone ? "cleared" : "partly" };
    },

    /** Finishes what a stop left aside. */
    async sweep(): Promise<void> {
      if (!existsSync(aside)) return;
      for (const name of readdirSync(aside)) await removeAside(name);
    },
  };
}
