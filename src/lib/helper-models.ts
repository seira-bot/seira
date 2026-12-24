import type { InstanceInfo } from "@/state/store";
import { usableModels } from "./ai-pool";
import { configuredModelInstances } from "./engine-rail";
import { repeatedModelLabels } from "./simple-model-menu";

/** A provider with one of its models, or without a model all of them. */
export interface HelperModel { instanceId: string; model?: string }

/** As many entries as the server keeps for one person. */
export const MAX_HELPER_MODELS = 200;

export const allowsAll = (allowed: readonly HelperModel[], instanceId: string): boolean =>
  allowed.some((entry) => entry.instanceId === instanceId && entry.model === undefined);

export const allowedModels = (allowed: readonly HelperModel[], instanceId: string): string[] =>
  allowed.flatMap((entry) => (entry.instanceId === instanceId && entry.model !== undefined ? [entry.model] : []));

export const withoutProvider = (allowed: readonly HelperModel[], instanceId: string): HelperModel[] =>
  allowed.filter((entry) => entry.instanceId !== instanceId);

export const withAll = (allowed: readonly HelperModel[], instanceId: string, on: boolean): HelperModel[] =>
  [...withoutProvider(allowed, instanceId), ...(on ? [{ instanceId }] : [])];

export const withModel = (allowed: readonly HelperModel[], instanceId: string, model: string, on: boolean): HelperModel[] =>
  [...allowed.filter((entry) => entry.instanceId !== instanceId || entry.model !== model), ...(on ? [{ instanceId, model }] : [])];

const covers = (allowed: readonly HelperModel[], { instanceId, model }: HelperModel): boolean =>
  allowsAll(allowed, instanceId) || (model !== undefined && allowedModels(allowed, instanceId).includes(model));

const coversEach = (allowed: readonly HelperModel[], entries: readonly HelperModel[]) => entries.every((entry) => covers(allowed, entry));

export const sameChoice = (one: readonly HelperModel[], other: readonly HelperModel[]): boolean => coversEach(one, other) && coversEach(other, one);

/** Whether `next` takes back a model of a provider that is still here. */
export function takesBack(saved: readonly HelperModel[], next: readonly HelperModel[], providers: readonly InstanceInfo[]): boolean {
  const here = new Set(providers.map(({ instanceId }) => instanceId));
  return !coversEach(next, saved.filter(({ instanceId }) => here.has(instanceId)));
}

/** The providers to choose from: the ones set up here, and every other known one that already has a choice. */
export function helperProviders(visible: readonly InstanceInfo[], known: readonly InstanceInfo[], chosen: readonly HelperModel[]): InstanceInfo[] {
  const ids = new Set([
    ...configuredModelInstances(visible).filter((instance) => !instance.policy).map(({ instanceId }) => instanceId),
    ...chosen.map(({ instanceId }) => instanceId),
  ]);
  return known.filter(({ instanceId }) => ids.has(instanceId));
}

export const removedProviders = (known: readonly InstanceInfo[], allowed: readonly HelperModel[]): string[] => {
  const here = new Set(known.map(({ instanceId }) => instanceId));
  return [...new Set(allowed.map(({ instanceId }) => instanceId))].filter((id) => !here.has(id));
};

export type HelperModelOption = Pick<InstanceInfo["models"]["options"][number], "id" | "label"> & {
  /** Another model of the provider has the same name, so only the id tells them apart. */
  repeated?: true;
  /** Chosen before, and the provider does not offer it now. */
  gone?: true;
};

export function helperModelOptions(instance: InstanceInfo, chosen: readonly HelperModel[]): HelperModelOption[] {
  const picked = allowedModels(chosen, instance.instanceId);
  const usable = new Set(usableModels(instance).map(({ id }) => id));
  const options = instance.models.options.filter(({ id }) => usable.has(id) || picked.includes(id));
  const repeated = repeatedModelLabels(options);
  const offered = new Set(options.map(({ id }) => id));
  return [
    ...options.map(({ id, label }) => ({ id, label, ...(repeated.has(label) ? { repeated: true as const } : {}) })),
    ...[...new Set(picked)].filter((id) => !offered.has(id)).map((id) => ({ id, label: id, gone: true as const })),
  ];
}
