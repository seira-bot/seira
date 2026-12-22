const GATEWAY = /^(?:opencode-go|opencode|zen|openrouter|vercel|groq|fireworks(?:-ai)?|together(?:_ai)?|deepinfra|cerebras|togetherai|ollama|lmstudio|local)\//i;

/** Provider namespaces an aggregator or a model id can carry. */
const PROVIDER_NAMESPACE = /^(?:anthropic|openai|google|meta-llama|meta|mistralai|deepseek|qwen|moonshotai|moonshot|x-ai|xai|z-ai|zhipu|minimax|cohere|perplexity|amazon|nvidia|nousresearch|microsoft|cursor|factory)\//i;

/** The model id without its gateway prefix and provider namespaces. An unknown namespace stays. */
export function withoutModelNamespace(model: string): string {
  let id = model.replace(GATEWAY, "");
  while (PROVIDER_NAMESPACE.test(id)) id = id.replace(PROVIDER_NAMESPACE, "");
  return id;
}
