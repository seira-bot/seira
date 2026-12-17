import { Worker } from "node:worker_threads";
import { lstatSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "../../config.ts";
import { newEventId, newId, type ModelCatalog, type ProviderDriver, type RuntimeEvent, type RuntimeEventListener, type SendTurnInput } from "../../contracts.ts";
import { ensurePrivateDir } from "../../data-dir.ts";
import { STORE_OPENCODE_URL, storeOpenCodePath } from "../../mac-app-store.ts";
import { MODEL_CONSENT_REQUIRED, modelConsentGranted, requireModelConsent } from "../../model-consent.ts";

const ID = "opencodeGo";
const EMPTY: ModelCatalog = { default: "", options: [] };
const NO_MODEL = "Choose an available free OpenCode model.";
const UNAVAILABLE = "OpenCode could not answer. Try again or choose another free model.";
const LIMITED = "OpenCode has reached its free usage limit. Wait and try again or choose another free model.";
const allowed = () => Boolean(storeOpenCodePath()) && modelConsentGranted(ID, STORE_OPENCODE_URL);

export function storeOpenCodeEnvironment(home: string): Record<string, string> {
  return {
    HOME: home, PATH: "", TMPDIR: home, XDG_CONFIG_HOME: join(home, "config"),
    XDG_CACHE_HOME: join(home, "cache"), XDG_DATA_HOME: join(home, "data"), XDG_STATE_HOME: join(home, "state"),
    OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_DISABLE_DEFAULT_PLUGINS: "1", OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1", OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
    OPENCODE_DISABLE_LSP_DOWNLOAD: "1", OPENCODE_DISABLE_SHARE: "1",
  };
}

interface Answer {
  models?: { id: string; name: string }[];
  model?: string;
  text?: string;
  error?: string;
}

function catalogOf(answer: Answer): ModelCatalog {
  const options = (answer.models ?? []).filter(({ id }) => /^opencode\/[a-zA-Z0-9][a-zA-Z0-9._-]*-free$/.test(id)
    && !/^opencode\/nemotron/i.test(id)).map(({ id, name }) => ({ id, label: name }));
  const preferred = options.find(({ id }) => id === "opencode/deepseek-v4.1-flash-free");
  return { default: preferred?.id ?? options[0]?.id ?? "", options };
}

function promptFor(turn: SendTurnInput): string {
  return [turn.system, ...(turn.transcript ?? []).map(message => message.role + ": " + message.text), turn.text]
    .filter(Boolean).join("\n\n");
}

async function exchange(signal: AbortSignal, turn?: { prompt: string; model: string }) {
  requireModelConsent(ID, STORE_OPENCODE_URL);
  signal.throwIfAborted();
  const entry = storeOpenCodePath();
  if (!entry || !lstatSync(entry).isFile()) throw new Error(UNAVAILABLE);
  ensurePrivateDir(DATA_DIR);
  const home = mkdtempSync(join(DATA_DIR, "opencode-"));
  let worker: Worker | undefined;
  const timeout = AbortSignal.timeout(turn ? 180_000 : 55_000);
  const stop = AbortSignal.any([signal, timeout]);
  let onAbort: (() => void) | undefined;
  try {
    const answer = await new Promise<Answer>((resolve, reject) => {
      const fail = () => reject(new Error(UNAVAILABLE));
      requireModelConsent(ID, STORE_OPENCODE_URL);
      worker = new Worker(entry, {
        execArgv: [], env: storeOpenCodeEnvironment(home),
        workerData: { mode: turn ? "chat" : "check", home, ...turn },
      });
      worker.once("error", fail);
      worker.once("exit", fail);
      worker.once("message", resolve);
      onAbort = fail;
      stop.addEventListener("abort", fail, { once: true });
    });
    requireModelConsent(ID, STORE_OPENCODE_URL);
    if (answer.error === "limit") throw new Error(LIMITED);
    if (answer.error === "model") throw new Error(NO_MODEL);
    if (answer.error) throw new Error(UNAVAILABLE);
    if (turn && (answer.model !== turn.model || typeof answer.text !== "string" || !answer.text.trim())) throw new Error(UNAVAILABLE);
    return { text: answer.text ?? "", models: catalogOf(answer) };
  } finally {
    if (onAbort) stop.removeEventListener("abort", onAbort);
    try {
      await worker?.terminate();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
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
