import { APP_FEATURES, type AppFeature } from "../shared/app-features.ts";

export interface ProductKnowledgeContext {
  tools: ReadonlySet<string>;
  /** Whether seira_read may read a URI. The same tool may be there only to find skills. */
  reader: boolean;
  phone: boolean;
  workspace: boolean;
}

const features = new Map(APP_FEATURES.map((feature) => [feature.id, feature]));
const help = new Map<string, string>([
  ["settings", "Ask about one setting at a time. A saved value can differ from the effective value because of policy, an override or a pending restart. Report each only when observed. Keep keys on secure cards, never in chat. Check the applied result before claiming a change; a pending approval is not a change."],
  ["workflows", "Use a workflow for the steps and a routine for when they run. A webhook or app event can also start a workflow. Use rules for fixed choices and bot steps for judgment. Compare sample results before saving a proposal. A saved workflow does not prove a schedule is active."],
  ["a2a-agents", "On a self-hosted server or a shared computer, an admin can link an outside agent. For outgoing work the admin supplies its address and any required token. For incoming work expose only the intended bots and keep the approval cap. Never put tokens in chat. A configured link is not proof the agent is online."],
  ["android-usb", "Connect the physical Android phone over USB and authorize USB debugging on the phone. An unauthorized or missing device requires the person's help. Never wake, unlock or operate a phone just to answer a status question."],
  ["skills", "Describe the task or type / followed by a skill name and the task. A skill supplies instructions, not new permissions. A library entry alone does not mean this bot can use it. Read only instructions offered for the current task."],
]);

function capabilities(id: string, context: ProductKnowledgeContext): string {
  if (id === "android-usb") {
    const check = context.phone ? " For an authorized check use only the phone status tool." : "";
    return ` USB phone tools: ${context.phone ? "available" : "unavailable"} this turn. Device presence and USB authorization: unknown.${check}`;
  }
  if (id === "files" || id === "skills" || id === "memory") {
    return ` Workspace file support: ${context.workspace ? "available" : "unavailable"} this turn. Folder permissions still apply.`;
  }
  return "";
}

export function formatProductFeature(feature: AppFeature, context: ProductKnowledgeContext, place?: string): string {
  const available = feature.tools?.filter((tool) => context.tools.has(tool));
  const tools = available ? ` (tools: ${available.join(", ") || "none available"})` : "";
  const uri = context.reader ? ` seira://${feature.id}` : "";
  return `${feature.name}${place ? ` — ${place}` : ""}: ${feature.does}${tools}${capabilities(feature.id, context)}${uri}`;
}

const featureIndex = APP_FEATURES.map(({ id, name }) => `seira://${id} — ${name}`).join("\n");
const helpIndex = [...help.keys()].map((id) => `help://${id} — ${features.get(id)!.name}`).join("\n");

export function readProductKnowledge(uri: string, context: ProductKnowledgeContext): string | undefined {
  if (uri === "seira://features") return `Product features, not viewer destinations or live status:\n${featureIndex}`;
  if (uri === "help://topics") return `Bundled help, not live status:\n${helpIndex}`;
  const isHelp = uri.startsWith("help://");
  if (!isHelp && !uri.startsWith("seira://")) return undefined;
  const id = uri.slice(isHelp ? "help://".length : "seira://".length);
  const feature = features.get(id);
  if (!feature) return undefined;
  const topic = help.get(id);
  if (isHelp && !topic) return undefined;
  const lines = [
    "Product support only. Tools listed are available this turn, not proof of permission, effective settings or live status. Without an authorized observation, report status as unknown.",
    formatProductFeature(feature, context),
  ];
  if (isHelp) lines.push(topic!);
  else if (topic && context.reader) lines.push(`Help: help://${id}`);
  if (context.tools.has("app_settings")) {
    lines.push("Use app_settings action=places for viewer destinations; offer only its results. Use find/get for effective settings.");
  }
  return lines.join("\n");
}
