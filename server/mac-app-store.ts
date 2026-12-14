import type { InstanceConfigMap } from "./contracts.ts";

export const STORE_INSTALL_REFUSAL = "The Mac App Store edition cannot install or run external programs.";
export const STORE_SERVICE_REFUSAL = "The Mac App Store edition supports approved chat providers only.";

export function macAppStore(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SEIRA_MAC_APP_STORE === "1";
}

export function storeInstances(instances: InstanceConfigMap): InstanceConfigMap {
  return Object.fromEntries(Object.entries(instances).filter(([, instance]) => instance.driver === "openai-compat"));
}
