// The provider that a planned task of a test was approved with. Nothing reads what it reaches.
import type { ProviderInstance } from "../contracts.ts";
import type { ProviderBinding } from "../subagent-groups/provider-binding.ts";

export const BINDING: ProviderBinding = { endpoint: "00000000-0000-4000-8000-000000000001", account: "00000000-0000-4000-8000-000000000002" };

/** What a runner gets for a provider that still reaches what the task was approved with. */
export const bound = (instance: ProviderInstance | null) => instance && { instance, binding: BINDING };
