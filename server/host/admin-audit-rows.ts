import type { IncomingMessage } from "node:http";

import type { WebhookTrigger } from "../../shared/webhooks.ts";
import { type AdminActionRow, BOT_AUDIT_FIELDS, botAuditSnapshot, botChangeRows, TEAM_BOT_AUDIT_FIELDS } from "../admin-activity.ts";
import type { AuditPlan } from "../admin-audit-plan.ts";
import type { DepartmentGrant } from "../department-grants.ts";
import { parsedBodyOf } from "../harness/http.ts";
import type { SessionRegistry } from "../sessions.ts";
import type { Store } from "../store.ts";
import type { WebhookManager } from "../webhooks.ts";

/** The admin activity rows that one request leaves behind: what the request named or created, compared with the state
 * the server held before it. `beginAdminAudit` in server/index.ts starts the audit and calls `adminAuditRows` when the
 * request finishes. */
export interface AdminAuditRowsDeps {
  /** True on a Cloud team, where a bot's name, title, description, soul and color are audited too. */
  cloudTeam: boolean;
  // Late-bound singletons: server/index.ts creates them after this factory runs, so they are read per call.
  store(): Pick<Store, "bot" | "group">;
  sessions(): Pick<SessionRegistry, "list" | "openPairings">;
  webhooks(): Pick<WebhookManager, "list">;
}

export function createAdminAuditRows(deps: AdminAuditRowsDeps) {
  const CLOUD_TEAM = deps.cloudTeam;
  const WEBHOOK_AUDIT_FIELDS = ["name", "prompt", "botId", "runOn", "enabled", "eventTypes", "payloadFilter"] as const;
  const BOT_AUDITED = CLOUD_TEAM ? TEAM_BOT_AUDIT_FIELDS : BOT_AUDIT_FIELDS;
  const auditBot = (id: string | undefined) => (id ? botAuditSnapshot(deps.store().bot(id) as unknown as Record<string, unknown> | null, BOT_AUDITED) : null);
  const auditHook = (id: string | undefined) => (id ? deps.webhooks().list().find((hook) => hook.id === id) : undefined);
  const hookFields = (hook: WebhookTrigger, fields: readonly string[] = WEBHOOK_AUDIT_FIELDS) =>
    Object.fromEntries(fields.map((field) => [field, (hook as unknown as Record<string, unknown>)[field] ?? null]));

  function requestedBotFields(req: IncomingMessage, path: string): string[] {
    if (path.endsWith("/always-allow")) return ["alwaysAllow"];
    if (path.endsWith("/model")) return ["modelSelection"];
    const body = parsedBodyOf(req);
    if (!body || typeof body !== "object" || Array.isArray(body)) return [];
    const fields = new Set(Object.keys(body));
    if (fields.has("autoApprove") || fields.has("approvalMode")) fields.add("autoApprove").add("approvalMode");
    if (fields.has("chiefOfStaff")) fields.add("managedSections");
    return [...fields];
  }

  function adminAuditRows(
    plan: AuditPlan,
    req: IncomingMessage,
    path: string,
    before: { bot: Record<string, unknown> | null; botName?: string; hook?: WebhookTrigger; session?: ReturnType<SessionRegistry["list"]>[number]; roomFloor?: unknown; granted: DepartmentGrant[] },
    answered: unknown,
  ): Array<Omit<AdminActionRow, "at" | "actor">> {
    const rows: Array<Omit<AdminActionRow, "at" | "actor">> = [];
    const reply = answered && typeof answered === "object" ? answered as Record<string, unknown> : {};
    const idOf = (value: unknown) => (value && typeof value === "object" && typeof (value as { id?: unknown }).id === "string" ? (value as { id: string }).id : undefined);
    if (plan.botId) rows.push(...botChangeRows({ id: plan.botId, name: deps.store().bot(plan.botId)?.name }, before.bot, auditBot(plan.botId), requestedBotFields(req, path), BOT_AUDITED));
    // A new department this request made, added to a Chief in charge of every department (server/department-grants.ts).
    for (const grant of before.granted) rows.push(...botChangeRows(grant, { managedSections: grant.before }, { managedSections: grant.after }, ["managedSections"], BOT_AUDITED));
    if (plan.createsBots) {
      const created = [idOf(reply.bot), ...(Array.isArray(reply.bots) ? reply.bots.map(idOf) : [])].filter((id): id is string => Boolean(id));
      for (const id of new Set(created)) {
        const fields = auditBot(id);
        if (fields) rows.push({ category: "bot", action: "bot.create", target: { kind: "bot", id, name: deps.store().bot(id)!.name }, after: fields });
      }
    }
    if (plan.deletesBot && before.bot && !deps.store().bot(plan.deletesBot)) {
      rows.push({ category: "bot", action: "bot.delete", target: { kind: "bot", id: plan.deletesBot, ...(before.botName ? { name: before.botName } : {}) }, before: before.bot });
    }
    const hookTarget = (hook: WebhookTrigger) => ({ kind: "webhook", id: hook.id, name: hook.name });
    if (plan.createsWebhook) {
      const hook = auditHook(idOf(reply.webhook));
      if (hook) rows.push({ category: "webhook", action: "webhook.create", target: hookTarget(hook), after: hookFields(hook) });
    }
    if (plan.webhookId && before.hook) {
      const after = auditHook(plan.webhookId);
      if (!after) rows.push({ category: "webhook", action: "webhook.delete", target: hookTarget(before.hook), before: hookFields(before.hook) });
      else if (path.endsWith("/rotate")) rows.push({ category: "webhook", action: "webhook.rotate-secret", target: hookTarget(after) });
      else {
        const body = parsedBodyOf(req);
        const named = body && typeof body === "object" ? Object.keys(body) : [];
        const changed = WEBHOOK_AUDIT_FIELDS.filter((field) => named.includes(field) &&
          JSON.stringify(hookFields(before.hook!, [field])) !== JSON.stringify(hookFields(after, [field])));
        if (changed.length) {
          rows.push({ category: "webhook", action: "webhook.update", target: hookTarget(after), changed: [...changed], before: hookFields(before.hook, changed), after: hookFields(after, changed) });
        }
      }
    }
    if (before.session && !deps.sessions().list().some((session) => session.id === before.session!.id)) {
      const session = before.session;
      rows.push({ category: "session", action: "session.revoke", target: { kind: "session", id: session.id, name: session.id },
        before: { label: session.label, ...(session.email ? { email: session.email } : {}), scopes: session.scopes } });
    }
    if (plan.pairing) {
      const pairing = deps.sessions().openPairings().find((candidate) => candidate.id === reply.id);
      if (pairing) rows.push({ category: "session", action: "pairing.create", target: { kind: "pairing", name: pairing.label }, after: { label: pairing.label, scopes: pairing.scopes, ...(pairing.person ? { person: pairing.person } : {}) } });
    }
    if (plan.engineAction) rows.push({ category: "engine", action: `engine.${plan.engineAction.action}`, target: { kind: "engine", id: plan.engineAction.id } });
    const roomBody = plan.roomId ? parsedBodyOf(req) : undefined;
    const room = plan.roomId ? deps.store().group(plan.roomId) : undefined;
    if (room && roomBody && typeof roomBody === "object" && (roomBody as { resetAudience?: unknown }).resetAudience === true) {
      rows.push({ category: "visibility", action: "room.audience-reset", target: { kind: "room", id: room.id, name: room.name },
        changed: ["audienceFloor"], before: { audienceFloor: before.roomFloor ?? "everyone" }, after: { audienceFloor: room.audienceFloor ?? "everyone" } });
    }
    return rows;
  }

  return { auditBot, auditHook, adminAuditRows };
}
