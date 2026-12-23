// Which models Codex sends a deferred tool list to. A model without tool search is sent every MCP tool in full on
// every call. Codex decides it from the model list built into the CLI, so what it says is kept per CLI version.
import { execCli } from "../procs.ts";

export interface CodexListedModel { slug: string; toolSearch: boolean }

const listed = new Map<string, readonly CodexListedModel[]>();
/** When a version's list could not be read: asked again only later, so a CLI that hangs does not slow every engine check. */
const failed = new Map<string, number>();
const RETRY_MS = 10 * 60_000;
const reading = new Map<string, Promise<void>>();

/** The models of `codex debug models --bundled` (codex-cli 0.180.0), or null when any part of it is not as expected. */
export function parseCodexModelList(stdout: string): CodexListedModel[] | null {
  let models: unknown;
  try {
    models = (JSON.parse(stdout) as { models?: unknown } | null)?.models;
  } catch {
    return null;
  }
  if (!Array.isArray(models) || !models.length) return null;
  const found: CodexListedModel[] = [];
  for (const model of models as Array<{ slug?: unknown; supports_search_tool?: unknown } | null>) {
    if (typeof model?.slug !== "string" || !model.slug || typeof model.supports_search_tool !== "boolean") return null;
    found.push({ slug: model.slug, toolSearch: model.supports_search_tool });
  }
  return found;
}

/** Reads this CLI version's model list once, a failed read again after ten minutes. Never fails: a CLI that cannot say leaves its models unknown. */
export async function learnCodexToolSearch(cli: string, version: string, env: Record<string, string | undefined>): Promise<void> {
  if (listed.has(version) || Date.now() - (failed.get(version) ?? -Infinity) < RETRY_MS) return;
  const pending = reading.get(version) ?? new Promise<void>((resolve) => {
    execCli(cli, ["debug", "models", "--bundled"], { timeout: 8000, env: env as NodeJS.ProcessEnv, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
      const models = error ? null : parseCodexModelList(stdout);
      if (models) listed.set(version, models); else failed.set(version, Date.now());
      resolve();
    });
  }).finally(() => reading.delete(version));
  reading.set(version, pending);
  await pending;
}

const longestPrefix = (model: string, models: readonly CodexListedModel[]): CodexListedModel | undefined =>
  models.filter(({ slug }) => model.startsWith(slug)).sort((a, b) => b.slug.length - a.slug.length)[0];

/** Whether Codex defers MCP tools for `model`, or null when this version's list is not known. As Codex matches it: the
 * listed name `model` starts with, the longest one, then the same without one `provider/` in front; no match has none. */
export function codexDefersTools(version: string | null | undefined, model: string): boolean | null {
  const models = version ? listed.get(version) : undefined;
  if (!models) return null;
  const suffix = /^[A-Za-z0-9_-]+\/([^/]+)$/.exec(model)?.[1];
  return (longestPrefix(model, models) ?? (suffix ? longestPrefix(suffix, models) : undefined))?.toolSearch ?? false;
}
