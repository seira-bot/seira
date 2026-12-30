import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { InstanceConfig, InstanceConfigMap, ModelCatalog, ProviderAdapter, ProviderInstance, ProviderSnapshot } from "./contracts.ts";
import type { ProviderRegistry } from "./harness/registry.ts";
import { MAX_RECOVERY_BACKUPS, selectionKey, uniqueSelections } from "./model-selection-schema.ts";
import { supportsWorkspaceFiles } from "./workspace.ts";
import type { ModelSelection } from "../shared/wire.ts";

type RouteRegistry = Pick<ProviderRegistry, "get"> & Partial<Pick<ProviderRegistry, "knownSnapshot">>;

export interface ApprovedTurnRoutes {
  assert(selection: ModelSelection): void;
  stamp(selection: ModelSelection): string;
}

const routeKey = ({ instanceId, model, effort, variant }: ModelSelection) =>
  JSON.stringify([instanceId, model, effort, variant]);

function endpoint(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const url = URL.parse(value);
  return url ? url.origin + url.pathname : undefined;
}

interface Destination { route: string; account?: string }

function destinationOf(key: string, driver: string, entry?: InstanceConfig, snapshot?: ProviderSnapshot): Destination {
  const config = entry?.config as { url?: string; baseUrl?: string; endpoint?: string | { url?: string }; managed?: { url?: string };
    accountId?: string; configDir?: string; chatgptPlan?: boolean } | undefined;
  const env = entry?.environment;
  const { method, organization, email } = snapshot?.account ?? {};
  // Only routing fields: the config and environment also hold credentials.
  const route = JSON.stringify([
    key, driver, config?.accountId, config?.chatgptPlan, config?.configDir, env?.CODEX_HOME, env?.CLAUDE_CONFIG_DIR,
    endpoint(config?.url), endpoint(config?.baseUrl), endpoint(config?.managed?.url),
    endpoint(typeof config?.endpoint === "string" ? config.endpoint : config?.endpoint?.url),
    endpoint(env?.ANTHROPIC_BASE_URL), endpoint(env?.OPENAI_BASE_URL), endpoint(env?.OPENAI_API_BASE),
  ]);
  return method || organization || email ? { route, account: JSON.stringify([method, organization, email]) } : { route };
}

export function approveTurnRoutes(
  selections: readonly ModelSelection[], registry: RouteRegistry, configs: () => InstanceConfigMap = () => ({}),
): ApprovedTurnRoutes {
  const approved = new Map<string, { instance: ProviderInstance; destination: Destination }>();
  const saved = configs();
  for (const selection of selections) {
    const key = routeKey(selection);
    if (approved.has(key)) continue;
    const id = selection.instanceId;
    const instance = registry.get(id);
    if (instance?.enabled) approved.set(key, { instance, destination: destinationOf(key, instance.driverKind, saved[id], registry.knownSnapshot?.(id)) });
  }
  const stamp = (selection: ModelSelection) => {
    const key = routeKey(selection), id = selection.instanceId;
    const held = approved.get(key);
    const instance = registry.get(id);
    const now = instance?.enabled && instance === held?.instance ? destinationOf(key, instance.driverKind, configs()[id], registry.knownSnapshot?.(id)) : undefined;
    // An engine whose status is unread, or whose read failed, names no account: that alone is no change of account.
    if (!held || held.destination.route !== now?.route || (now.account && held.destination.account && now.account !== held.destination.account)) {
      throw new Error("The AI destination changed. Review the account and model, then send again.");
    }
    held.destination.account ??= now.account;
    return createHash("sha256").update(JSON.stringify([held.destination.route, held.destination.account])).digest("hex");
  };
  return { stamp, assert(selection) { stamp(selection); } };
}

type Engine = { driverKind: string; capabilities: ProviderAdapter["capabilities"] };
type Backup = Pick<ModelSelection, "instanceId" | "model">;

type RecoveryConfig<T extends Backup> = { automaticRecovery?: { enabled: boolean; backup?: T }; automaticRecoveryLaterBackups?: T[] };
type RecoveryPatch<T extends Backup> = { automaticRecovery: { enabled: boolean; backup?: T }; automaticRecoveryLaterBackups: T[] };

/** Every backup chosen for Automatic recovery, in order and each once, whether it is on or not. The later backups count
 * only after a first one: a client that knows only `automaticRecovery` clears it and leaves them stored, unused. */
export function chosenRecoveryBackups<T extends Backup>(cfg: RecoveryConfig<T>): T[] {
  const first = cfg.automaticRecovery?.backup;
  return first ? uniqueSelections([first, ...(cfg.automaticRecoveryLaterBackups ?? [])]) : [];
}

/** Whether a retry walks the installation's chain: a bot with no backups of its own, and later backups after the first.
 * Otherwise it goes by position, as a bot's own backups and a single backup always have. A message that started walking
 * the chain (`tried` carried on) keeps walking it while it is edited, also down to one backup. */
export function walksRecoveryChain(bot: { fallback?: Backup[] }, cfg: RecoveryConfig<Backup>, tried?: readonly string[]): boolean {
  return tried !== undefined || (!bot.fallback?.length && chosenRecoveryBackups(cfg).length > 1);
}

/** Where a recovery stands for one request: the position after its last backup, and each model it started on or tried. */
export type RecoveryProgress = { index?: number; tried?: readonly string[] };

/** `tried` with `selection` added once. */
export const withTried = (tried: readonly string[] | undefined, selection: Backup): string[] =>
  [...new Set([...tried ?? [], selectionKey(selection)])];

/** Which of `backups` a retry starts next, or -1. By position after the last one tried, unless it walks the chain: then
 * a model this request already started on or tried is never tried again, however the list was rebuilt or edited
 * meanwhile, and no more than MAX_RECOVERY_BACKUPS backups are tried in all. */
export function nextRecoveryIndex<T extends Backup>(
  backups: readonly T[], progress: RecoveryProgress, chain: boolean, usable: (candidate: T) => boolean = () => true,
): number {
  if (!chain) return backups.findIndex((candidate, index) => index >= (progress.index ?? 0) && usable(candidate));
  const left = untriedRecoveryBackups(backups, progress.tried ?? []);
  return backups.findIndex((candidate) => left.includes(candidate) && usable(candidate));
}

/** The backups a request walking the chain may still move to: none it started on or tried, and none once it has tried
 * MAX_RECOVERY_BACKUPS (`tried` also holds the model it started on). */
export function untriedRecoveryBackups<T extends Backup>(backups: readonly T[], tried: readonly string[]): T[] {
  return tried.length > MAX_RECOVERY_BACKUPS ? [] : backups.filter((candidate) => !tried.includes(selectionKey(candidate)));
}

/** Automatic recovery without the backups `gone` names, or undefined when it names none. Those left keep their order,
 * and the first left replaces a first backup that went; later backups with no first one stay unused. Off once none is left. */
export function withoutRecoveryBackups<T extends Backup>(cfg: RecoveryConfig<T>, gone: (selection: T) => boolean): RecoveryPatch<T> | undefined {
  const first = cfg.automaticRecovery?.backup, later = cfg.automaticRecoveryLaterBackups ?? [];
  if (!(first && gone(first)) && !later.some(gone)) return undefined;
  const left = later.filter((selection) => !gone(selection));
  const backup = first && gone(first) ? left.shift() : first;
  return { automaticRecovery: backup ? { enabled: cfg.automaticRecovery?.enabled ?? false, backup } : { enabled: false }, automaticRecoveryLaterBackups: left };
}

/** Whether `sent` only removes or reorders backups of a recovery that is on. Such a save needs no check: it adds nothing,
 * and a check would keep every unavailable backup in the list while there are two of them. */
export function onlyKeepsRecoveryBackups(cfg: RecoveryConfig<Backup>, sent: readonly (Backup | undefined)[]): boolean {
  const saved = cfg.automaticRecovery?.enabled ? chosenRecoveryBackups(cfg) : [];
  return sent.every((selection) => saved.some((kept) => isDeepStrictEqual(kept, selection)));
}

/** Takes the backups `gone` names out of `cfg`. Saved first, so a refused save changes nothing. */
export function dropRecoveryBackups<T extends Backup>(cfg: RecoveryConfig<T>, gone: (selection: T) => boolean,
  save: (recovery: RecoveryPatch<T>) => void): void {
  const recovery = withoutRecoveryBackups(cfg, gone);
  if (recovery) { save(recovery); Object.assign(cfg, recovery); }
}

/** The backups a bot's turn tries, in order, when its AI provably never started it: the bot's own list, which needs no
 * switch, or else the installation's chain while Automatic recovery is on. */
export function startupBackups(bot: { fallback?: Backup[] }, cfg: RecoveryConfig<Backup> = {}): Backup[] {
  if (bot.fallback?.length) return bot.fallback;
  return cfg.automaticRecovery?.enabled && cfg.automaticRecovery.backup ? chosenRecoveryBackups(cfg) : [];
}

export const offersModel = (models: Pick<ModelCatalog, "default" | "options"> | undefined, model: string): boolean =>
  Boolean(models && (model === models.default || models.options.some((option) => option.id === model)));

/** Whether a startup retry skips a backup whose engine no longer offers its model, instead of choosing it and ending
 * the recovery on the switch's refusal: only on the installation's chain. A bot's own backups and a single backup go
 * by position as before, and a takeover's list was already checked against the catalog. */
export function checksChainCatalog(bot: { fallback?: Backup[] }, chain: boolean, takeover: boolean): boolean {
  return chain && !takeover && !bot.fallback?.length;
}

/** An automatic switch must not strand the task without its tools or move its filesystem to another machine. A USB
 * phone is not one of those tools: only Codex and Pi drive one, Claude offers it on every desktop, and no Cloud has a
 * USB port, so counting it left a limited Claude bot with no backup but those two. */
export function recoveryCapabilityError(from: Engine, to: Engine): string | undefined {
  if (supportsWorkspaceFiles(from.driverKind) !== supportsWorkspaceFiles(to.driverKind)) {
    return "The backup cannot use the same workspace.";
  }
  const tools = ["agentsMcp", "computerMcp", "composioMcp", "dataMcp", "emailMcp", "githubMcp", "deviceMcp",
    "browserMcp", "localComputerMcp", "customMcp", "images"] as const;
  if (tools.some(key => from.capabilities[key] === true && to.capabilities[key] !== true)) {
    return "The backup does not support all of this AI's tools and attachments.";
  }
}
