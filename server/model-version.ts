import { withoutModelNamespace } from "../shared/model-namespace.ts";
import { typedOpenCodeModel } from "../shared/opencode-model-id.ts";
import { codexTierOf } from "./drivers/codex-tier.ts";
import { decodeInjectId } from "./drivers/local-inject.ts";
import { pickedName } from "./drivers/ollama-context.ts";

export interface ModelVersion {
  /** Compare by this: every spelling of one model version has the same key. */
  key: string;
  /** The recorded id without its provider, date, effort and other wrappers: the name of a model nothing else names. */
  id: string;
}

/** The services an engine reaches a model through, as OpenCode and Pi write them before the model. */
const SERVICE = /^(?:amazon-bedrock|azure|chutes|deepseek-ai|deepseek-official|github-copilot|google-vertex(?:-anthropic)?|greenference|kimi-code|models|ollama-cloud|openai-codex|venice|zai|zai-coding-plan)\//i;
/** Bedrock: an optional region, the vendor and a dot (`us.anthropic.claude-opus-5-5`). */
const BEDROCK = /^(?:(?:global|apac|us-gov|[a-z]{2})\.)?(?:amazon|anthropic|cohere|meta|mistral|openai)\.(?=.)/i;
/** Bedrock's first revision of a versioned model (`-v1:0`). `claude-v1` is a model name, not a revision. */
const BEDROCK_REVISION = /(?<=\d)-v1(?::0)?$/i;
/** `[1m]`, or the parameters of a Cursor session id (`[context=256k,reasoning_effort=high]`). */
const PARAMETERS = /\[[^[\]]*\]$/;
/** A free offer of the model, or the tag Ollama adds to a name without one. */
const MARKER = /(?:[:-]free|:latest)$/i;
/** A full release date. Four digits (`-2512`, `-1017`) stay: Mistral and DeepSeek name different models that way. */
const DATE = /[-@]20\d{2}(?:(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])|-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))$/;
/** `max` is not here: `gpt-5.1-codex-max` and `qwen3.8-max` are models. */
const EFFORT = /-(?:minimal|low|medium|high|xhigh)(?=(?:-fast)?$)/i;
/** Claude's thinking is a mode of the same model, where `kimi-k2-thinking` is a model. */
const CLAUDE_THINKING = /^(claude-.*\d.*)-thinking(?:-max)?$/i;

function untilStable(value: string, step: (value: string) => string): string {
  for (let before = value; ; before = value) {
    value = step(before) || before;
    if (value === before) return value;
  }
}

/** An effort follows a versioned name: `mistral-medium` is a model. */
function withoutEffort(id: string): string {
  const match = EFFORT.exec(id);
  return match && /\d/.test(id.slice(0, match.index)) ? id.replace(EFFORT, "") : id;
}

/** The version a recorded model id belongs to. There is no list of models: an id Seira has never seen is a version of its
 * own, and what it cannot read stays in the id, so two models never share a version by mistake. */
export function modelVersion(recorded: string): ModelVersion {
  const raw = recorded.trim();
  const picked = pickedName(typedOpenCodeModel(raw) ?? decodeInjectId(raw)?.model ?? raw);
  const named = untilStable(picked, (id) => withoutModelNamespace(id.replace(SERVICE, "")));
  const bedrock = BEDROCK.test(named);
  const id = untilStable(bedrock ? named.replace(BEDROCK, "") : named, (value) => {
    const base = (codexTierOf(value)?.model ?? value).replace(PARAMETERS, "").replace(MARKER, "").replace(DATE, "");
    return withoutEffort(bedrock ? base.replace(BEDROCK_REVISION, "") : base).replace(CLAUDE_THINKING, "$1");
  });
  // `5.5` and `5-5` are one version; the dot in a size such as `3.5b` stays.
  return { key: id.toLowerCase().replace(/(\d)\.(?=\d+(?![\da-z]))/g, "$1-"), id };
}
