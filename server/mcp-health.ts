// Whether each command MCP server starts, started the way a bot's AI would start it. One that does not start is left
// out of turns (an engine that mounts it anyway fails it on every session, and Claude Code then repeats the failure
// under every tool search), the person hears about it once, and it is tried again on its own. A bot's own server is
// checked for that bot, and so is any server for a bot whose box shows it only its chosen folders. For the others a
// server starts the same, so one check stands for them all.
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";

import { writeFileAtomic } from "./atomic.ts";
import type { McpServerSpec, StdioMcpSpec } from "./contracts.ts";

/** A server that did not start is tried again after this long; one that started is trusted this long. */
export const RECHECK_FAILED_MS = 30 * 60_000;
export const RECHECK_STARTED_MS = 6 * 60 * 60_000;
/** A server that did not start is first tried again this soon, with or without a turn: at a restart what it needs (the
 * network, a port or lock of the process before) may come back only a moment later. */
export const RETRY_SOON_MS: readonly number[] = [15_000, 60_000, 5 * 60_000];
const CHECKS_AT_ONCE = 2;
/** The check that stands for every bot that starts the server the same way. */
const EVERY_BOT = "*";

export interface McpStartCheck { ok: boolean; at: number; error?: string }
interface ServerHealth { key: string; checks: Record<string, McpStartCheck>; told?: string }
type Bot = { id: string; name: string };
type CommandServer = StdioMcpSpec & { bot?: string };

export interface McpHealthDeps {
  file: string;
  /** The enabled command servers, by name. */
  servers(): Record<string, CommandServer>;
  /** The bots whose turns start `name`. */
  users(name: string): Bot[];
  /** Starts the server as `botId`'s AI would and lists its tools. */
  start(name: string, server: StdioMcpSpec, botId: string): Promise<{ ok: true } | { ok: false; error: string }>;
  /** Says it to the person, once. */
  tell(text: string, about: Bot): void;
  /** Whether this bot's commands see another computer than the other bots' do (a box with only its chosen folders). */
  apart?(botId: string): boolean;
  now?(): number;
  /** Runs `work` after `ms`, without keeping the server alive for it. */
  later?(work: () => void, ms: number): void;
}

/** The server's identity for its checks: what runs, and the files its command line names, so a fix shows. */
export function startKey(server: StdioMcpSpec): string {
  const files = [server.command, ...server.args].filter((value) => isAbsolute(value)).map((path) => {
    try { const stat = statSync(path); return [path, stat.size, stat.mtimeMs]; } catch { return [path, null]; }
  });
  return createHash("sha256").update(JSON.stringify([server.command, server.args, Object.entries(server.env).sort(), files])).digest("hex").slice(0, 32);
}

/** A server's name as a tool's name in a sentence: "blender" is "Blender". */
export const toolLabel = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);
export const nameList = (names: readonly string[]) => names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/** The one plain line about a server that does not start. */
export function offNotice(name: string, owner: Bot | null): string {
  return `${owner ? `${owner.name}'s ${toolLabel(name)} tool` : `The ${toolLabel(name)} tool`} doesn't start, so it's off for now. It comes back on its own once it starts.`;
}

export function createMcpHealth(deps: McpHealthDeps) {
  const now = deps.now ?? Date.now;
  const later = deps.later ?? ((work: () => void, ms: number) => { setTimeout(work, ms).unref(); });
  let state: Record<string, ServerHealth> = {};
  try { state = JSON.parse(readFileSync(deps.file, "utf8")) as Record<string, ServerHealth>; } catch {}
  const save = () => { try { writeFileAtomic(deps.file, JSON.stringify(state), { mode: 0o600 }); } catch (error) { console.warn("[mcp] could not save server checks:", error); } };
  const running = new Map<string, Promise<void>>();
  const generations = new Map<string, number>();
  /** The early tries used up since a check last passed, by check. */
  const retried = new Map<string, number>();
  const retrying = new Set<string>();
  const waiting: Array<{ id: string; go: () => void }> = [];
  let active = 0;
  const slot = async <T,>(id: string, work: () => Promise<T>): Promise<T> => {
    if (active >= CHECKS_AT_ONCE) await new Promise<void>((resolve) => waiting.push({ id, go: resolve }));
    active += 1;
    try { return await work(); } finally { active -= 1; waiting.shift()?.go(); }
  };
  /** A turn waits for this check: it goes before the ones that only fill in the rest. */
  const hurry = (id: string) => {
    const at = waiting.findIndex((entry) => entry.id === id);
    if (at > 0) waiting.unshift(...waiting.splice(at, 1));
  };

  const standsFor = (server: CommandServer, botId: string) => (server.bot || deps.apart?.(botId) ? botId : EVERY_BOT);
  const checkOf = (name: string, server: CommandServer, botId: string): McpStartCheck | undefined => {
    const health = state[name];
    return health && health.key === startKey(server) ? health.checks?.[standsFor(server, botId)] : undefined;
  };
  const due = (check: McpStartCheck | undefined) => !check || now() - check.at >= (check.ok ? RECHECK_STARTED_MS : RECHECK_FAILED_MS);

  const stillSet = (name: string, server: CommandServer, key: string, generation: number): boolean => {
    const current = deps.servers()[name];
    return Boolean(current) && (generations.get(name) ?? 0) === generation && current!.bot === server.bot && startKey(current!) === key;
  };

  const retrySoon = (id: string, name: string, server: CommandServer, stand: string, key: string, generation: number) => {
    const wait = RETRY_SOON_MS[retried.get(id) ?? 0];
    if (wait === undefined || retrying.has(id)) return;
    retrying.add(id);
    retried.set(id, (retried.get(id) ?? 0) + 1);
    later(() => {
      retrying.delete(id);
      if (!stillSet(name, server, key, generation) || state[name]?.checks?.[stand]?.ok !== false) return;
      const bot = deps.users(name).find((user) => standsFor(server, user.id) === stand);
      if (bot) void check(name, server, bot.id);
    }, wait);
  };

  const record = (id: string, name: string, server: CommandServer, botId: string, stand: string, key: string, generation: number, result: { ok: true } | { ok: false; error: string }) => {
    if (!stillSet(name, server, key, generation)) return;
    if (result.ok) retried.delete(id);
    else retrySoon(id, name, server, stand, key, generation);
    const health = state[name]?.key === key && state[name]!.checks ? state[name]! : (state[name] = { key, checks: {} });
    health.checks[stand] = result.ok ? { ok: true, at: now() } : { ok: false, at: now(), error: result.error };
    // Said for one bot's box, it can still be said for every bot; the other way round it is already known.
    const forAll = stand === EVERY_BOT;
    const tell = !result.ok && (forAll ? health.told !== key : !health.told?.startsWith(key));
    if (tell) health.told = forAll || server.bot ? key : `${key} ${stand}`;
    save();
    if (!tell) return;
    const users = deps.users(name);
    const about = users.find((bot) => bot.id === botId) ?? (forAll ? users[0] : undefined);
    if (about) deps.tell(offNotice(name, forAll ? null : about), about);
  };

  const check = (name: string, server: CommandServer, botId: string, turnWaits = false): Promise<void> => {
    const key = startKey(server);
    const generation = generations.get(name) ?? 0;
    const stand = standsFor(server, botId);
    const id = `${name}\u0000${stand}\u0000${key}\u0000${generation}`;
    const pending = running.get(id);
    if (pending) {
      if (turnWaits) hurry(id);
      return pending;
    }
    // A bot that was limited, or no longer is, while its check waited: the result would stand for the wrong bots.
    const work = slot(id, async () => (standsFor(server, botId) === stand ? deps.start(name, server, botId) : null))
      .catch((error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }))
      .then((result) => { if (result) record(id, name, server, botId, stand, key, generation, result); })
      .finally(() => running.delete(id));
    running.set(id, work);
    if (turnWaits) hurry(id);
    return work;
  };

  const checkUsers = (name: string, wanted: (last: McpStartCheck | undefined) => boolean) => {
    const server = deps.servers()[name];
    if (!server) return;
    const seen = new Set<string>();
    for (const bot of deps.users(name)) {
      const stand = standsFor(server, bot.id);
      if (seen.has(stand)) continue;
      seen.add(stand);
      if (wanted(checkOf(name, server, bot.id))) void check(name, server, bot.id);
    }
  };

  return {
    /** Before a turn: waits for the first check of each of the bot's command servers, and starts any check due again in
     * the background, so a turn waits for a server at most once. */
    async prepare(botId: string, names: readonly string[]): Promise<void> {
      const servers = deps.servers(), first: Promise<void>[] = [];
      for (const name of names) {
        const server = servers[name];
        if (!server) continue;
        const last = checkOf(name, server, botId);
        if (!last) first.push(check(name, server, botId, true));
        else if (due(last)) void check(name, server, botId);
      }
      await Promise.all(first);
    },
    /** `mounted` without the command servers that did not start. */
    usable<T extends McpServerSpec>(botId: string, mounted: Record<string, T>): Record<string, T> {
      const servers = deps.servers();
      return Object.fromEntries(Object.entries(mounted).filter(([name]) => !servers[name] || checkOf(name, servers[name], botId)?.ok !== false));
    },
    /** Which of `names` are left out of this bot's turns, with why. */
    off(botId: string, names: readonly string[]): Array<{ name: string; error: string }> {
      const servers = deps.servers();
      return names.flatMap((name) => {
        const last = servers[name] ? checkOf(name, servers[name], botId) : undefined;
        return last && !last.ok ? [{ name, error: last.error ?? "It did not start." }] : [];
      });
    },
    /** Who a server is off for, by bot id. */
    offFor(name: string): string[] {
      const server = deps.servers()[name];
      return server ? deps.users(name).filter((bot) => checkOf(name, server, bot.id)?.ok === false).map((bot) => bot.id) : [];
    },
    /** The bot's AI reported these did not connect: each is checked again now. */
    engineFailed(botId: string, names: readonly string[]): void {
      const servers = deps.servers();
      for (const name of names) if (servers[name]) void check(name, servers[name], botId);
    },
    /** A server was added, changed or turned on: checked again now. */
    changed(name: string): void {
      generations.set(name, (generations.get(name) ?? 0) + 1);
      delete state[name];
      save();
      checkUsers(name, () => true);
    },
    /** At start, in the background: every enabled command server not checked yet, or that did not start last time. */
    checkAll(): void {
      for (const name of Object.keys(deps.servers())) checkUsers(name, (last) => due(last) || last?.ok === false);
    },
    /** Settles once every check started so far has. */
    async settled(): Promise<void> {
      while (running.size) await Promise.all(running.values());
    },
  };
}

export type McpHealth = ReturnType<typeof createMcpHealth>;
