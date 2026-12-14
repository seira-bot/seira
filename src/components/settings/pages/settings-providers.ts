import type { InstanceInfo } from "@/state/store";
import { accountGroupOf, accountGroupTitle, accountsReady, type AccountGroup } from "../../EngineAccounts";
import { engineReady } from "../../EngineLibrary";
import { isApiKeyEngine } from "../../EngineSetup";

export function listedProviders(instances: InstanceInfo[]) {
  return instances.filter((i) => i.readOnly || i.cli !== undefined || i.cliDefault !== undefined || i.snapshot.state === "unavailable" || isApiKeyEngine(i) || i.claudeEndpoint !== undefined || i.claudeBedrock !== undefined || i.codexEndpoint !== undefined);
}

/** A provider's accounts share one card, which takes the place of its first account and, with two or more accounts,
 * the provider's name. */
export function groupedAccounts(listed: InstanceInfo[]) {
  const groups = new Map<AccountGroup, InstanceInfo[]>();
  for (const instance of listed) {
    const group = accountGroupOf(instance);
    if (group) groups.set(group, [...groups.get(group) ?? [], instance]);
  }
  const groupOf = (instance: InstanceInfo) => {
    const group = accountGroupOf(instance);
    return group && groups.get(group)?.[0] === instance ? group : null;
  };
  const titleOf = (instance: InstanceInfo) => {
    const group = groupOf(instance);
    return group && groups.get(group)!.length > 1 ? accountGroupTitle(group) : instance.displayName;
  };
  const accountsOf = (instance: InstanceInfo) => {
    const group = groupOf(instance);
    return group ? groups.get(group)! : [instance];
  };
  const isReady = (instance: InstanceInfo) => accountsReady(accountsOf(instance));
  return { groups, groupOf, titleOf, accountsOf, isReady, rows: listed.filter((instance) => !accountGroupOf(instance) || groupOf(instance)) };
}

export function readyProviders(instances: InstanceInfo[]): InstanceInfo[] {
  const { rows, accountsOf } = groupedAccounts(listedProviders(instances));
  return rows.flatMap((instance) => accountsOf(instance).filter(engineReady).slice(0, 1));
}
