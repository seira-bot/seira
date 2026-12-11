// Where a MiniMax engine sends its requests: the instance URL, then MINIMAX_BASE_URL, then mmx-cli's own config.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

export const DEFAULT_URL = "https://api.minimax.io/v1";
export const CN_URL = "https://api.minimaxi.com/v1";

export interface LocalMiniMaxConfig {
  apiKey: string;
  url: string;
  defaultModel: string;
}

const localConfigSchema = z.object({
  api_key: z.string().optional(),
  region: z.enum(["global", "cn"]).optional(),
  base_url: z.string().optional(),
  default_text_model: z.string().optional(),
});

export function normalizedApiUrl(value: string): string {
  const root = value.trim().replace(/\/+$/, "");
  return root.endsWith("/v1") ? root : `${root}/v1`;
}

export function loadLocalMiniMaxConfig(home = homedir()): LocalMiniMaxConfig {
  try {
    const raw = localConfigSchema.parse(JSON.parse(readFileSync(join(home, ".mmx", "config.json"), "utf8")));
    const configuredUrl = raw.base_url?.trim()
      ? raw.base_url
      : raw.region === "cn" ? CN_URL : DEFAULT_URL;
    return {
      apiKey: raw.api_key?.trim() ?? "",
      url: normalizedApiUrl(configuredUrl),
      defaultModel: raw.default_text_model?.trim() ?? "",
    };
  } catch {
    return { apiKey: "", url: DEFAULT_URL, defaultModel: "" };
  }
}

/** The URL a MiniMax instance really uses. `decodeMinimaxConfig` and `create` in minimax.ts read the same three sources in the same order. */
export function minimaxEffectiveUrl(configUrl: unknown, home = homedir()): string {
  const own = typeof configUrl === "string" ? configUrl.trim() : "";
  const fromEnv = process.env.MINIMAX_BASE_URL?.trim();
  if (own) return normalizedApiUrl(own);
  if (fromEnv) return normalizedApiUrl(fromEnv);
  return loadLocalMiniMaxConfig(home).url;
}

/** The workspace key may go only to MiniMax's own hosts. Any other effective URL means a proxy or another host. */
export function minimaxUsesOwnHost(configUrl: unknown, home = homedir()): boolean {
  const url = minimaxEffectiveUrl(configUrl, home).replace(/\/+$/u, "");
  return url === DEFAULT_URL || url === CN_URL;
}
