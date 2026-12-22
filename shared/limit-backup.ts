/** Engines a person signs in to with a subscription whose usage limit refuses turns. */
const SUBSCRIPTION_DRIVERS: ReadonlySet<string> = new Set(["claudeAgent", "codex", "grokAgent", "antigravityAgent", "opencodeGo"]);

type Engine = { instanceId: string; driverKind: string };

/** `other` is another sign-in to `main`'s subscription engine. At `main`'s usage limit it takes over only while the
 * person has turned on account rotation (rotating accounts to get past a provider's usage limit can break its terms),
 * or when it bills each use instead of drawing on a plan; it always takes over while `main` is signed out. */
export function otherSignInOfSameSubscription(main: Engine, other: Engine): boolean {
  return other.instanceId !== main.instanceId && other.driverKind === main.driverKind && SUBSCRIPTION_DRIVERS.has(main.driverKind);
}

/** The version of the account rotation warning a person agreed to. Raise it when the warning says something new: rotation then stays off until someone agrees again. */
export const ROTATION_WARNING = 1;

/** Moving a conversation to another account of the same service at a usage limit. Off until a person read the warning and agreed. */
export interface AccountRotation { enabled: boolean; accepted?: number | undefined }

export const rotatesAccounts = (rotation: AccountRotation | undefined): boolean => rotation?.enabled === true && rotation.accepted === ROTATION_WARNING;
