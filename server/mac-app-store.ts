import { isAbsolute, resolve } from "node:path";
import type { InstanceConfigMap } from "./contracts.ts";

export const STORE_INSTALL_REFUSAL = "The Mac App Store edition cannot install or run external programs.";
export const STORE_SERVICE_REFUSAL = "The Mac App Store edition supports approved chat providers only.";

export function macAppStore(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SEIRA_MAC_APP_STORE === "1";
}

export const STORE_OPENCODE_URL = "https://opencode.ai";

export function storeOpenCodePath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const worker = env.SEIRA_MAS_OPENCODE_PATH;
  if (!macAppStore(env) || !worker || !isAbsolute(worker) || resolve(worker) !== worker) return;
  if (env.SEIRA_DESKTOP_PARENT === "1") {
    const resources = env.SEIRA_RESOURCES_PATH;
    if (!resources || !isAbsolute(resources) || worker !== resolve(resources, "ai", "opencode.mjs")) return;
  }
  return worker;
}

export function storeInstances(instances: InstanceConfigMap, includeBundle = false): InstanceConfigMap {
  const allowed = Object.fromEntries(Object.entries(instances).filter(([id, instance]) => id !== "opencodeGo" && instance.driver === "openai-compat"));
  if ((includeBundle || instances.opencodeGo?.driver === "opencodeGo") && storeOpenCodePath()) {
    allowed.opencodeGo = { driver: "opencodeGo", displayName: "OpenCode" };
  }
  return allowed;
}
