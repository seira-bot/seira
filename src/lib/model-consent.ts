import type { ConfigStatus, InstanceInfo } from "@/state/store";

export function authorizedModels(instances: readonly InstanceInfo[], config?: Pick<ConfigStatus, "macAppStore" | "modelConsent"> | null) {
  return instances.filter(instance => instance.consentUrl
    ? config?.modelConsent?.[instance.instanceId] === instance.consentUrl
    : !config?.macAppStore);
}

export function isStoreOpenCode(instance: InstanceInfo): boolean {
  return instance.instanceId === "opencodeGo" && instance.driverKind === "opencodeGo" && Boolean(instance.consentUrl);
}

export function storeOpenCodeReady(instance: InstanceInfo): boolean {
  return isStoreOpenCode(instance) && instance.snapshot.state === "available" && instance.snapshot.authenticated !== false
    && Boolean(instance.models.default.trim()) && !instance.policy;
}
