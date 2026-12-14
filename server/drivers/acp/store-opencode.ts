import { spawn } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "../../config.ts";
import { newEventId, newId, type ModelCatalog, type ProviderDriver, type RuntimeEvent, type RuntimeEventListener, type SendTurnInput } from "../../contracts.ts";
import { ensurePrivateDir } from "../../data-dir.ts";
import { STORE_OPENCODE_URL, storeOpenCodePath } from "../../mac-app-store.ts";
import { MODEL_CONSENT_REQUIRED, modelConsentGranted, requireModelConsent } from "../../model-consent.ts";
import { killCliTree } from "../../procs.ts";
import { runAcpOneShot } from "./background-text.ts";
import { acpModelOption } from "./config-options.ts";

const ID = "opencodeGo";
const EMPTY: ModelCatalog = { default: "", options: [] };
const NO_MODEL = "Choose an available free OpenCode model.";
const UNAVAILABLE = "OpenCode could not answer. Try again or choose another free model.";
const LIMITED = "OpenCode has reached its free usage limit. Wait and try again or choose another free model.";
const allowed = () => Boolean(storeOpenCodePath()) && modelConsentGranted(ID, STORE_OPENCODE_URL);

export function storeOpenCodeEnvironment(home: string): Record<string, string> {
  // OpenCode has specific defaults that can override its wildcard permission.
  const permission = Object.fromEntries([
    "*", "external_directory", "read", "edit", "write", "patch", "apply_patch", "bash", "shell",
    "glob", "grep", "list", "task", "lsp", "skill", "webfetch", "websearch", "codesearch",
    "todoread", "todowrite", "question", "doom_loop",
  ].map(name => [name, "deny"]));
  return {
    HOME: home, PATH: "", TMPDIR: home, XDG_CONFIG_HOME: join(home, "config"),
    XDG_CACHE_HOME: join(home, "cache"), XDG_DATA_HOME: join(home, "data"), XDG_STATE_HOME: join(home, "state"),
    OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_DISABLE_DEFAULT_PLUGINS: "1", OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1", OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
    OPENCODE_DISABLE_LSP_DOWNLOAD: "1", OPENCODE_DISABLE_SHARE: "1",
    OPENCODE_PERMISSION: JSON.stringify(permission),
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      enabled_providers: ["opencode"], permission, autoupdate: false, share: "disabled",
      snapshot: false, mcp: {}, plugin: [],
    }),
  };
}

export function storeOpenCodeCatalog(session: unknown): ModelCatalog {
  const model = acpModelOption(session);
  if (model?.configId !== "model") return EMPTY;
  // OpenCode's Nemotron trial endpoints prohibit personal data.
  const options = model.options.filter(({ id }) => /^opencode\/[a-zA-Z0-9][a-zA-Z0-9._-]*-free$/.test(id) && !/^opencode\/nemotron/i.test(id));
  const preferred = options.find(({ id }) => id === "opencode/deepseek-v4.1-flash-free");
  return { default: preferred?.id ?? options[0]?.id ?? "", options };
}

function promptFor(turn: SendTurnInput): string {
  return [turn.system, ...(turn.transcript ?? []).map(message => message.role + ": " + message.text), turn.text]
    .filter(Boolean).join("\n\n");
}

function openCodeFailure(error: unknown): Error {
  const limited = /free[-_ ](?:usage[-_ ])?limit|rate[-_ ]limit|too many requests|\b429\b/i.test(JSON.stringify(error) ?? "");
  return new Error(limited ? LIMITED : UNAVAILABLE);
}

async function exchange(signal: AbortSignal, turn?: { prompt: string; model: string }) {
  requireModelConsent(ID, STORE_OPENCODE_URL);
  const command = storeOpenCodePath();
  if (!command || !lstatSync(command).isFile()) throw new Error(UNAVAILABLE);
  ensurePrivateDir(DATA_DIR);
  const home = mkdtempSync(join(DATA_DIR, "opencode-"));
  const cwd = join(home, "chat");
  let models = EMPTY;
  try {
    mkdirSync(cwd, { mode: 0o700 });
    const env = storeOpenCodeEnvironment(home);
    const text = await runAcpOneShot({
      displayName: "OpenCode", command, argv: ["acp"], cwd, env,
      // Never use the generic CLI launcher, PATH search, the shell, or the user's workspace or environment.
      spawn: () => {
        requireModelConsent(ID, STORE_OPENCODE_URL);
        return spawn(command, ["acp"], { cwd, env, stdio: ["pipe", "pipe", "pipe"], shell: false });
      },
      kill: killCliTree, options: { signal }, timeoutMs: turn ? 180_000 : 25_000,
      prompt: turn?.prompt ?? null, defaultModel: turn?.model ?? "", pickAuthMethod: () => null,
      authRequired: false, loginNote: UNAVAILABLE, requestError: openCodeFailure,
      configure: async ({ session, sessionId, request }) => {
        models = storeOpenCodeCatalog(session);
        if (!turn) return;
        if (!models.options.some(({ id }) => id === turn.model)) throw new Error(NO_MODEL);
        const selected = await request("session/set_config_option", { sessionId, configId: "model", value: turn.model });
        if (acpModelOption(selected)?.currentValue !== turn.model) throw new Error(NO_MODEL);
        requireModelConsent(ID, STORE_OPENCODE_URL);
      },
    });
    return { text, models };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

export const storeOpenCodeDriver: ProviderDriver<null> = {
  driverKind: ID,
  metadata: { displayName: "OpenCode" },
  models: EMPTY,
  decodeConfig: () => null,
  defaultConfig: () => null,
  async create(input) {
    if (input.instanceId !== ID || !storeOpenCodePath()) throw new Error(UNAVAILABLE);
    const listeners = new Set<RuntimeEventListener>();
    const emit = (event: RuntimeEvent) => { for (const listener of listeners) listener(event); };
    const active = new Map<string, { turnId: string; abort: AbortController; done: Promise<void> }>();
    let catalog = EMPTY;
    let pending: { abort: AbortController; done: Promise<void> } | undefined;
    let disposed = false;
    const refreshModels = async () => {
      if (disposed || !allowed()) { catalog = EMPTY; return; }
      if (pending) return pending.done;
      const abort = new AbortController();
      const done = exchange(abort.signal).then(({ models }) => {
        catalog = !abort.signal.aborted && allowed() ? models : EMPTY;
      }, () => { catalog = EMPTY; }).finally(() => { pending = undefined; });
      pending = { abort, done };
      return done;
    };
    const stopAll = async () => {
      pending?.abort.abort();
      const turns = [...active.values()];
      for (const turn of turns) turn.abort.abort();
      await Promise.all([pending?.done, ...turns.map(turn => turn.done)]);
    };
    return {
      instanceId: ID, driverKind: ID, displayName: "OpenCode", enabled: input.enabled,
      get models() { return allowed() ? catalog : EMPTY; },
      refreshModels,
      async snapshot() {
        if (!allowed()) return { state: "unavailable", reason: MODEL_CONSENT_REQUIRED };
        if (!catalog.options.length) await refreshModels();
        return catalog.options.length && allowed()
          ? { state: "available", authenticated: true, freeFallback: true, version: null }
          : { state: "unavailable", reason: NO_MODEL };
      },
      adapter: {
        provider: ID, capabilities: { sessionModelSwitch: "in-session" },
        async sendTurn(turn) {
          requireModelConsent(ID, STORE_OPENCODE_URL);
          const { threadId } = turn;
          if (disposed || active.has(threadId)) throw new Error(UNAVAILABLE);
          if (!catalog.options.length) await refreshModels();
          const model = turn.model || catalog.default;
          if (!catalog.options.some(option => option.id === model)) throw new Error(NO_MODEL);
          requireModelConsent(ID, STORE_OPENCODE_URL);
          if (disposed || active.has(threadId)) throw new Error(UNAVAILABLE);
          const turnId = newId();
          const abort = new AbortController();
          const base = () => ({ eventId: newEventId(), provider: ID, threadId, turnId, createdAt: new Date().toISOString() });
          const done = Promise.resolve().then(async () => {
            let ok = false;
            try {
              const { text } = await exchange(abort.signal, { model, prompt: promptFor(turn) });
              if (abort.signal.aborted) return;
              emit({ ...base(), type: "content.delta", streamKind: "assistant_text", delta: text });
              emit({ ...base(), type: "item.completed", itemType: "assistant_text", text });
              ok = true;
            } catch (error) {
              if (!abort.signal.aborted) {
                const message = error instanceof Error && [NO_MODEL, LIMITED, MODEL_CONSENT_REQUIRED].includes(error.message)
                  ? error.message : UNAVAILABLE;
                emit({ ...base(), type: "runtime.error", message, terminal: true });
              }
            } finally {
              active.delete(threadId);
              emit({ ...base(), type: "turn.completed", ok, cost: null, stopReason: ok ? null : abort.signal.aborted ? "interrupted" : "error" });
            }
          });
          active.set(threadId, { turnId, abort, done });
          emit({ ...base(), type: "turn.started" });
          emit({ ...base(), type: "session.started", sessionId: null, model });
          return { turnId };
        },
        async interruptTurn(threadId, turnId) {
          const turn = active.get(threadId);
          if (!turn || (turnId && turnId !== turn.turnId)) return;
          turn.abort.abort();
          await turn.done;
        },
        respondToRequest: async () => "unavailable",
        hasSession: threadId => active.has(threadId),
        stopAll,
        onEvent(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
      },
      async dispose() { disposed = true; await stopAll(); listeners.clear(); },
    };
  },
};
