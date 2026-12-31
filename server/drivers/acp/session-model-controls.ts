import { type ServerText } from "../../../shared/server-text.ts";
import type { ModelCatalog, ModelVariantOption, SendTurnInput } from "../../contracts.ts";
import { decodeInjectId } from "../local-inject.ts";
import { acpModelOption, acpVariantOption, offeredModels } from "./config-options.ts";
import type { AcpSupport } from "./core.ts";
import type { AcpModelCatalog } from "./model-catalog.ts";
import type { AcpSession } from "./turn-state.ts";

export interface AcpModelSelection {
  configId: string;
  /** A saved passthrough id that leaves the native session's model unchanged. */
  agentDefault?: string;
  /** Accept ACP's legacy models state and session/set_model when no model config option exists. */
  allowLegacy?: boolean;
  /** Ids a successful set confirms by leaving `currentValue` unset. Every other id still needs the string. */
  unsetIds?: readonly string[];
  /** The agent can open a session before it knows all its models, and looks for one again when it is asked for it. */
  late?: true;
}

/** How long a turn waits for its model: while the agent loads, and after that when Seira's own list has the model. */
const LOADING_MS = 60_000, LISTED_MS = 15_000;
/** While OpenCode 2 loads its settings it looks for an unknown model for five seconds (2.2.5, 2.5.1, 2.6.7). A refusal in less
 * than this says that it has loaded them, and that the list it looked in is whole. */
export const LOOKS_AGAIN_MS = 4_000;

interface ModelControlsInput {
  selection?: AcpModelSelection;
  variants: boolean;
  displayName: string;
  model(): string | undefined;
  reportedModel(): string | undefined;
  state(): any;
  store(result: any): void;
  report(model: string, variants: { options: ModelVariantOption[]; currentValue?: string }): void;
}

type Request = (method: string, params: unknown, timeoutMs: number, receive?: (result: any) => void) => Promise<any>;

export class SessionModelControls {
  private revision = 0;
  private readonly input: ModelControlsInput;
  constructor(input: ModelControlsInput) { this.input = input; }

  usesAgentDefault(): boolean {
    return this.input.selection?.agentDefault !== undefined
      && this.input.model() === this.input.selection.agentDefault;
  }

  modelOf(result: any): string | null {
    const configId = this.input.selection?.configId ?? "model";
    if (this.input.selection?.allowLegacy) return acpModelOption(result, configId)?.currentValue ?? null;
    const option = (Array.isArray(result?.configOptions) ? result.configOptions : [])
      .find((entry: any) => entry?.id === configId);
    return typeof option?.currentValue === "string" ? option.currentValue : null;
  }

  receive(result: any, replace = false): void {
    if (!replace && !Array.isArray(result?.configOptions) && !result?.models) return;
    const state = replace ? result : { ...this.input.state(), ...result };
    this.input.store(state);
    this.revision++;
    if (!this.input.variants) return;
    const model = this.input.model();
    const nativeModel = this.usesAgentDefault() ? model : this.modelOf(state) ?? model;
    if (!nativeModel) return;
    const option = acpVariantOption(state);
    this.input.report(nativeModel === model ? this.input.reportedModel() ?? nativeModel : nativeModel, {
      options: option?.options ?? [],
      ...(option?.currentValue !== undefined ? { currentValue: option.currentValue } : {}),
    });
  }

  /** Waits until the session offers the model of the turn, or the first choice of Seira's list when the turn names none. It also
   * ends when the agent has loaded and Seira's list does not have the model either, because then it is gone. `fresh`: the
   * process started for this turn. Security: the turn does not start on another model while the agent may still find this one,
   * because that can be another provider. */
  async awaitModel(request: Request, sessionId: string, timeoutMs: number, seira: { catalog: AcpModelCatalog; requested: string | undefined; fresh: boolean }): Promise<void> {
    const { selection, displayName } = this.input, { models, unconfirmed } = seira.catalog, wanted = this.input.model() || models.default;
    if (!selection?.late || !wanted) return;
    const listed = unconfirmed || models.options.some(({ id }) => id === wanted || id === seira.requested);
    const started = Date.now();
    let loaded: number | undefined;
    while (!offeredModels(this.input.state(), selection.configId).includes(wanted)) {
      const asked = Date.now();
      try {
        await request("session/set_config_option", { sessionId, configId: selection.configId, value: wanted }, timeoutMs, (response) => this.receive(response));
        return;
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code !== -32602) throw error;
      }
      const answered = Date.now();
      loaded = answered - asked < LOOKS_AGAIN_MS ? loaded ?? answered : undefined;
      if (loaded === undefined) {
        if (answered - started > LOADING_MS) throw new Error(`${displayName} is still loading its models, so this turn did not start. Send your message again in a moment.`);
        continue;
      }
      if (!listed || !seira.fresh) return;
      // Nobody chose this model. The agent's list can come just after its first refusal, so its second one decides.
      if (!this.input.model() && answered > loaded) return;
      if (answered - loaded > LISTED_MS) {
        void seira.catalog.refresh();
        throw Object.assign(new Error(`${displayName} does not offer ${wanted} at the moment, so this turn did not start. Send your message again, or choose another model for this bot.`), { acpSessionFailure: true });
      }
      await new Promise((resolve) => { setTimeout(resolve, 500); });
    }
  }

  confirms(model: string | undefined): boolean {
    if (!model || this.usesAgentDefault()) return true;
    const selected = this.modelOf(this.input.state());
    return selected === model || (selected === null && this.input.selection?.unsetIds?.includes(model) === true);
  }

  variant(value: string | undefined): NonNullable<ReturnType<typeof acpVariantOption>> {
    if (!this.input.variants) throw new Error(`${this.input.displayName} does not support model variants`);
    const option = acpVariantOption(this.input.state());
    if (!option || !option.options.some((entry) => entry.id === value)) {
      throw new Error(`${this.input.displayName} does not advertise variant ${value} for this model`);
    }
    return option;
  }

  async select(request: Request, sessionId: string, timeoutMs: number): Promise<string | null> {
    const wanted = this.input.model();
    let selected = this.modelOf(this.input.state());
    if (!wanted || this.usesAgentDefault() || wanted === selected) return selected;
    const configId = this.input.selection?.configId ?? "model";
    const option = this.input.selection?.allowLegacy ? acpModelOption(this.input.state(), configId) : undefined;
    if (option && option.configId === undefined) {
      if (!option.options.some((entry) => entry.id === wanted)) {
        throw new Error(`${this.input.displayName} does not advertise model ${wanted}`);
      }
      const before = this.revision;
      await request("session/set_model", { sessionId, modelId: wanted }, timeoutMs, (response) => {
        if (response?.models || Array.isArray(response?.configOptions)) this.receive(response, true);
        if (this.revision === before) {
          // ACP's legacy set_model succeeds with an empty result; it does not confirm the new model's thought options.
          this.receive({ models: { availableModels: option.options.map(({ id, label }) => ({ modelId: id, name: label })), currentModelId: wanted } }, true);
        }
      });
    } else {
      await request("session/set_config_option", { sessionId, configId: option?.configId ?? configId, value: wanted }, timeoutMs,
        (response) => this.receive(response));
    }
    selected = this.modelOf(this.input.state());
    if (!this.confirms(wanted)) {
      throw new Error(`${this.input.displayName} did not switch to ${wanted} (still ${selected ?? "unknown"})`);
    }
    return selected ?? wanted ?? null;
  }
}

export interface SessionModelPick {
  turn: SendTurnInput;
  variant: string | undefined;
  /** The picker id the session's thought options are reported under. */
  reportedModel: string | undefined;
  /** The models this session offered, kept for the next launch's default-model env; null leaves the set alone. */
  accountModels: ReadonlySet<string> | null;
  /** A pooled process missing a catalog model: the turn fails and respawns rather than run another model. */
  staleProcess: boolean;
  /** Tell the person the session runs another model than the one picked; once per session for each such swap. */
  notice: string | null;
  noticeText?: ServerText;
}

/** The model this turn asks the live session for, before the setter runs: a legacy id the driver maps
 * onto the session's catalog, or the driver's fallback for a model the session no longer offers. */
export function pickSessionModel(
  support: Pick<AcpSupport, "displayName" | "normalizeSessionSelection" | "fallbackModel" | "sessionModelEnv"> & { selectModel?: Pick<AcpModelSelection, "late"> },
  input: {
    configId: string;
    session: Pick<AcpSession, "sessionConfigResult" | "launchModel" | "fallbackNotice">;
    /** The turn as sent, with picker ids. */
    requested: SendTurnInput;
    /** The turn as the CLI runs it (a resolved wire model). */
    turn: SendTurnInput;
    variant: string | undefined;
    reportedModel: string | undefined;
    catalog: ModelCatalog;
    /** The engine itself gave this list, in this process. */
    confirmed: boolean;
    launchedThisTurn: boolean;
  },
): SessionModelPick {
  const { session, requested, catalog } = input;
  let { turn, variant, reportedModel } = input;
  const offered = offeredModels(session.sessionConfigResult, input.configId);
  const normalized = support.normalizeSessionSelection?.(turn, offered) ?? turn;
  if (normalized !== turn) {
    turn = normalized;
    variant = turn.variant;
  }
  const wanted = turn.model;
  const accountModels = support.sessionModelEnv && !session.launchModel && offered.length ? new Set(offered) : null;
  // A pooled process missing a catalog model predates the catalog: fail and respawn, never run another (the catalog holds picker ids; `wanted` may be the resolved wire id, so check both).
  const staleProcess = Boolean(support.fallbackModel && wanted && !input.launchedThisTurn && offered.length
    && !offered.includes(wanted) && catalog.options.some((option) => option.id === wanted || option.id === requested.model));
  let notice: string | null = null;
  let noticeText: ServerText | undefined;
  // A local injected model is never swapped for the account's fallback.
  if (support.fallbackModel && offered.length && !decodeInjectId(requested.model)
      && !staleProcess && (!wanted || !offered.includes(wanted))) {
    const fallback = support.fallbackModel(session.sessionConfigResult, catalog.default, wanted);
    if (fallback && fallback !== wanted && offered.includes(fallback)) {
      // Security: the other model can be another provider's, and nobody is there to read a notice.
      if (wanted && requested.exactModel) throw Object.assign(new Error(`${support.displayName} does not offer ${wanted}, so this run did not start. Choose another model for this bot or its routine.`), { acpSessionFailure: true });
      // A bot without a chosen model runs on the first one of Seira's list. The ids of the two lists compare only for some agents.
      const expected = wanted || (support.selectModel?.late && input.confirmed && catalog.default !== fallback ? catalog.default : undefined);
      const noticeKey = expected ? `${expected}\n${fallback}` : null;
      if (noticeKey && session.fallbackNotice !== noticeKey) {
        session.fallbackNotice = noticeKey;
        noticeText = { key: "chat.notice.acpModelFallback", params: { displayName: support.displayName, wanted: expected!, fallback } };
        notice = `${support.displayName} no longer offers ${expected}, so this conversation uses ${fallback}. ` +
          "Choose another model for this bot to stop seeing this.";
      }
      turn = { ...turn, model: fallback };
      reportedModel = fallback;
      variant = undefined;
    }
  }
  return { turn, variant, reportedModel, accountModels, staleProcess, notice, ...(noticeText ? { noticeText } : {}) };
}
