import { stripWorkspaceCredentialEnv } from "../config.ts";
import { augmentedPath } from "../env-path.ts";
import { PLAN_TOKEN_BRIDGE_ENV } from "./codex-plan-token.ts";

/** What a Codex process of this instance starts with, before its route adds its own key or home. */
export function codexBaseEnv(environment: Record<string, string | undefined>): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    ...environment,
    PATH: augmentedPath(),
    NPM_CONFIG_LOGLEVEL: "error",
  };
  // A leaked API key silently flips Codex's own ChatGPT login to pay-as-you-go.
  delete env.OPENAI_API_KEY;
  stripWorkspaceCredentialEnv(env);
  delete env.SEIRA_CHATGPT_TOKEN;
  delete env.SEIRA_CODEX_API_KEY;
  for (const name of PLAN_TOKEN_BRIDGE_ENV) delete env[name];
  return env;
}
