import type { InstanceInfo } from "./store";

/** The AIs the app can describe: the visible ones, then the hidden ones a bot or conversation may still use. Not a list to choose from. */
export function knownInstances(state: { instances: InstanceInfo[]; hiddenInstances?: InstanceInfo[] }): InstanceInfo[] {
  const hidden = (state.hiddenInstances ?? []).filter((hiddenOne) => !state.instances.some((instance) => instance.instanceId === hiddenOne.instanceId));
  return hidden.length ? [...state.instances, ...hidden] : state.instances;
}
