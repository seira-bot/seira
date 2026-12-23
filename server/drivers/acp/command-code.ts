// Command Code over ACP (`command-code acp`), billed to the Command Code account `cmd login` stored.
// Checked against command-code 1.88.4 (npm `command-code`, which installs the same program as `cmd`, `cmdc`,
// `commandcode` and `command-code`; the app runs `command-code` because `cmd` is the Windows shell). Its ACP
// initialize offers one auth method, `command-code-cli`, which only points at `cmd login`; session/new refuses a
// missing login with -32000 "Not authenticated. Run `cmd login` in a terminal first.". A session advertises its
// whole catalog as the `model` config option (95 models in 1.88.4, opening on the person's own default) and each model's
// effort as `effort`; session/set_config_option confirms both. Its modes are default (asks), auto-accept, plan,
// dont-ask and bypass. A session's model lives in `~/.commandcode/projects/<cwd slug>/<session id>.meta.json`;
// picking one there never changes the default the next session opens on.
import { readdir, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";

import { botBox } from "../../bot-box/box.ts";
import type { ModelCatalog, ProviderDriver, ProviderErrorCode, TextGenerationOptions } from "../../contracts.ts";
import { userHome } from "../../env-path.ts";
import {
  addedAccountEnvironment, API_KEY_ENV, API_TARGET_ENV, bindCommandCodeAccount, commandCodeAccountsOf, commandCodeCredential, commandCodeHome,
  commandCodeKeySignIn, commandCodeMayRead, noteOutsideLogin, isAddedCommandCodeAccount, outsideLoginPaths,
} from "./command-code-accounts.ts";
import { createAcpDriver, type AccountErrorCode, type AcpConfig, type AcpSupport } from "./core.ts";
import { discoverAcpModels, type AcpDiscoveryOptions } from "./custom-model-catalog.ts";
import { AcpLaunchRefused, launchBox, type AcpLaunch, type AcpLaunchTurn } from "./launch.ts";

/** Leaves the session on the model the person picked in Command Code itself. */
const AGENT_DEFAULT = { id: "agent-default", label: "Command Code default" };
const MODELS: ModelCatalog = { default: AGENT_DEFAULT.id, options: [AGENT_DEFAULT] };
const SPAWN_ARGS = ["acp"];
const SIGN_IN = "cmd login";
const LOGIN_NOTE = `Command Code is not signed in. Run ${SIGN_IN} in a terminal, or set ${API_KEY_ENV}, then check again.`;
const ADDED_LOGIN_NOTE = "This Command Code account is signed out. Sign in to it with an API key from Command Code Studio.";
const CHANGED = "chat.notice.commandCodeAccountChanged";
type Env = Record<string, string | undefined>;
// Set every turn: a person's own default mode must never skip the app's approvals.
const MODE_ASK = "default";
const MODE_FULL = "bypass";

/** Discovery switches its session through every model, which Command Code records under the discovery's own
 * temporary folder's project; only that session's files, and then its emptied project folder, are removed. */
export async function forgetCommandCodeDiscoverySession({ sessionId, env }: { sessionId: string; env: Record<string, string | undefined> }): Promise<void> {
  if (!/^[\w-]{1,128}$/.test(sessionId)) return;
  const projects = join(userHome(env), ".commandcode", "projects");
  const folders = await readdir(projects).catch(() => [] as string[]);
  for (const folder of folders.filter((name) => name.includes("seira-acp-models-"))) {
    const files = await readdir(join(projects, folder)).catch(() => [] as string[]);
    const ours = files.filter((name) => name.startsWith(`${sessionId}.`));
    if (!ours.length) continue;
    await Promise.all(ours.map((name) => rm(join(projects, folder, name), { force: true })));
    await rmdir(join(projects, folder)).catch(() => {});
  }
}

const DISCOVERY: AcpDiscoveryOptions = { passthrough: AGENT_DEFAULT, exitGraceMs: 1_000, forgetSession: forgetCommandCodeDiscoverySession };

/** The process of one instance with `key` in its environment, where the CLI takes it before any login file. */
function launchWith(env: Env, config: Pick<AcpConfig, "cli">, instanceId: string, key: string): AcpLaunch & { env: Env } {
  const own: Env = { ...env };
  for (const name of Object.keys(own)) if (name.toUpperCase() === API_KEY_ENV) delete own[name];
  own[API_KEY_ENV] = key;
  const launch = { command: config.cli, env: own, allowEnv: [API_KEY_ENV, ...API_TARGET_ENV] };
  if (!isAddedCommandCodeAccount(instanceId)) return launch;
  // Security: an unboxed bot's tools run as the server's own user and could read the key of every account.
  if (!botBox.enabled()) throw new AcpLaunchRefused("chat.notice.commandCodeNeedsBox");
  return { ...launch, instanceHome: commandCodeHome(instanceId), hide: outsideLoginPaths(), boxOnly: true };
}

export async function resolveCommandCodeModels(env: Env, config: Pick<AcpConfig, "cli">, instanceId = "", vouched: readonly string[] = []): Promise<ModelCatalog> {
  const credential = commandCodeCredential(env, instanceId);
  if (!credential && isAddedCommandCodeAccount(instanceId)) throw new Error(ADDED_LOGIN_NOTE);
  if (!credential) return discoverAcpModels(env, config.cli, SPAWN_ARGS, DISCOVERY);
  const launch = launchWith(env, config, instanceId, credential.key);
  return discoverAcpModels(launch.env, launch.command, SPAWN_ARGS, { ...DISCOVERY, box: launchBox(launch, vouched) });
}

/** Security: a conversation goes on only with the credential its first turn ran on, so its history never reaches another
 * account. The part of it after a Start fresh is a conversation of its own. Checked before the turn is set up and again right before a process gets it. */
async function resolveCommandCodeLaunch(env: Env, config: AcpConfig, instanceId: string, turn: AcpLaunchTurn): Promise<AcpLaunch> {
  const credential = commandCodeCredential(env, instanceId);
  if (!credential) throw new Error(isAddedCommandCodeAccount(instanceId) ? ADDED_LOGIN_NOTE : LOGIN_NOTE);
  const { background, threadId, freshStart: part = "" } = turn;
  const elsewhere = (id: string) => Object.values(commandCodeAccountsOf(instanceId, id)).some((digest) => digest !== credential.digest);
  const strays = () => {
    if (background) return background.conversations?.some(elsewhere) ?? false;
    const bound = commandCodeAccountsOf(instanceId, threadId)[part];
    if (bound === undefined ? turn.resumeCursor !== undefined && turn.resumeCursor !== null : bound !== credential.digest) return true;
    return turn.carriesEarlier === true && elsewhere(threadId);
  };
  const check = () => {
    // The turn's own environment is this call's snapshot; only what lives in a file can have changed since.
    if (commandCodeCredential(env, instanceId)?.digest !== credential.digest || strays()) throw new AcpLaunchRefused(CHANGED);
  };
  const launch = launchWith(env, config, instanceId, credential.key);
  check();
  return { ...launch, confirm: () => {
    check();
    if (!background) bindCommandCodeAccount(instanceId, threadId, part, credential.digest);
  } };
}

/** ACP's -32000 is `auth_required`; only the login refusal's own words make it one. */
export function classifyCommandCodeError(error: unknown): ProviderErrorCode | undefined {
  const value = error !== null && typeof error === "object" ? error as { code?: unknown; message?: unknown } : undefined;
  const text = typeof value?.message === "string" ? value.message.toLowerCase() : "";
  return value?.code === -32000 && /\bnot authenticated\b|\bcmd login\b/.test(text) ? "invalid_credentials" : undefined;
}

export function describeCommandCodeAccountError(code: AccountErrorCode): string {
  return code === "invalid_credentials" ? LOGIN_NOTE
    : "Command Code refused this request for the signed-in account. Check its plan and credits on commandcode.ai, then try again.";
}

const SUPPORT: AcpSupport = {
  driverKind: "commandCodeAgent",
  displayName: "Command Code",
  models: MODELS,
  defaultCli: "command-code",
  nativeSource: "command-code.acp",
  images: true,
  loginNote: LOGIN_NOTE,
  loginNoteOf: (instanceId) => isAddedCommandCodeAccount(instanceId) ? ADDED_LOGIN_NOTE : LOGIN_NOTE,
  install: {
    command: { darwin: "npm install -g command-code", linux: "npm install -g command-code", win32: "npm install -g command-code" },
    needsNode: true,
    docsUrl: "https://commandcode.ai/docs/acp",
    signInCommand: SIGN_IN,
  },
  spawnArgs: () => SPAWN_ARGS,
  credentialEnv: [API_KEY_ENV],
  resolveModels: (env, config, instanceId, _fresh, vouched) => resolveCommandCodeModels(env, config, instanceId, vouched),
  resolveCommand: resolveCommandCodeLaunch,
  transformEnv: (env, _config, instanceId) => { if (isAddedCommandCodeAccount(instanceId)) addedAccountEnvironment(env, instanceId); },
  // Without a key of Seira's choosing the CLI would read whatever login its files hold by then.
  requireAuthenticationBeforeSpawn: true,
  // Every fleet has this instance: the catalog comes from the startup cache and refreshes when the engine is picked.
  resolveModelsOnCreate: false,
  // command-code 1.89 acknowledges session/load in a live process but keeps the MCP connections it opened first,
  // so a rotated app bearer is answered "unauthorized" on every agents tool until the process is replaced.
  restartOnMcpChange: true,
  selectModel: { configId: "model", agentDefault: AGENT_DEFAULT.id },
  modelVariants: true,
  // The OS keeps no login the CLI could be walked through over ACP; `cmd login` opens a browser.
  pickAuthMethod: () => null,
  authFailure: "continue",
  isAuthenticated: (env, _config, instanceId) => commandCodeCredential(env, instanceId) !== null,
  classifyError: classifyCommandCodeError,
  describeAccountError: describeCommandCodeAccountError,
  accountErrorText: (code) => code === "invalid_credentials" ? undefined : { key: "chat.notice.commandCodeAccountRefused" },
  async configureSession({ request, sessionId, config }) {
    const modeId = config.fullAuto ? MODE_FULL : MODE_ASK;
    try {
      await request("session/set_mode", { sessionId, modeId });
    } catch (error) {
      throw new Error(`Command Code rejected permission mode "${modeId}": ${(error as Error).message}`);
    }
  },
  mayRead: commandCodeMayRead,
  buildPromptText: (turn) => (turn.system ? `${turn.system}\n\n${turn.text}` : turn.text),
};

const driver = createAcpDriver(SUPPORT);

export const CommandCodeAgentDriver: ProviderDriver<AcpConfig> = {
  ...driver,
  async create(input) {
    const instance = await driver.create(input);
    if (!isAddedCommandCodeAccount(input.instanceId)) {
      noteOutsideLogin({ ...process.env, ...input.environment });
      return instance;
    }
    let background = new AbortController();
    const signIn = commandCodeKeySignIn(input.instanceId, () => {
      background.abort(new Error("The Command Code account changed."));
      background = new AbortController();
      return instance.adapter.stopAll();
    });
    return Object.defineProperties({}, { ...Object.getOwnPropertyDescriptors(instance), ...Object.getOwnPropertyDescriptors({
      ...signIn,
      async completeAuthentication(flowId: string, key: string) {
        await signIn.completeAuthentication(flowId, key);
        void instance.refreshModels?.().catch(() => {});
      },
      generateMemoryText: (prompt: string, options: TextGenerationOptions = {}) => instance.generateMemoryText!(prompt,
        { ...options, signal: AbortSignal.any([background.signal, ...(options.signal ? [options.signal] : [])]) }),
    }) }) as typeof instance;
  },
};
