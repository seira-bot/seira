import type { ServerText } from "../../../shared/server-text.ts";
import type { ProviderErrorCode } from "../../contracts.ts";
import { runtimeErrorText } from "../runtime-notice-error.ts";
import { noticeFailure } from "../../chat-notices.ts";
import { engineFailure, providerErrorCode, stopFailure, type EngineFailure } from "../engine-errors.ts";

/** Failures fixed on the provider account, not by retrying; the reporting process stays pooled. */
export type AccountErrorCode = Extract<ProviderErrorCode,
  "invalid_credentials" | "inactive_subscription" | "insufficient_funds" | "quota_or_region_restriction">;
const ACCOUNT_ERROR_CODES: ReadonlySet<ProviderErrorCode> = new Set<AccountErrorCode>([
  "invalid_credentials", "inactive_subscription", "insufficient_funds", "quota_or_region_restriction",
]);
export const isAccountError = (code: ProviderErrorCode | undefined): code is AccountErrorCode =>
  code !== undefined && ACCOUNT_ERROR_CODES.has(code);

export interface AcpFailureSupport {
  /** The single MCP server the provider says prevented session setup. */
  failedMcpServer?(error: unknown): string | undefined;
  /** Classify provider-native failures without coupling the core to messages. */
  classifyError?(error: unknown): ProviderErrorCode | undefined;
  /** A session/prompt error saying the agent never reached its model; startup recovery then holds the ACK for it. */
  promptUnreachedModel?(error: unknown): boolean;
  /** Whether a prompt failure makes the provider's stored session unusable. */
  promptInvalidatedSession?(error: unknown): boolean;
  /** Whether usage is limited for the whole account or an allowance some models share. */
  limitFacts?(text: string, model?: string, error?: unknown): { limit: "engine" | "model"; limitModels?: string[]; limitResetsAt?: number };
  /** Whether the agent names the failure as a limit or a missing plan, so that another AI can carry on, whatever the words say. */
  namesLimit?(error: unknown): boolean;
  /** Plain words for an account failure in place of the provider's raw RPC text. */
  describeAccountError?(code: AccountErrorCode, model?: string): string;
  accountErrorText?(code: AccountErrorCode, model?: string): ServerText | undefined;
}

export function acpStopFailure(result: { error?: unknown; message?: unknown; stopReason?: string | null }, provider: string) {
  const message = typeof result?.error === "string" && result.error ? result.error
    : typeof result?.message === "string" && result.message ? result.message : undefined;
  if (message) return engineFailure(provider, message) ?? { message };
  const failure = stopFailure(result?.stopReason, provider) ?? noticeFailure("chat.notice.acpNoReason", { provider });
  return engineFailure(provider, failure.message) ?? failure;
}

/** DeepSeek Harness (dsh) words for an MCP server that failed to connect or sync its tools while the
 * session started. The whole error must be that failure (after an optional JSON-RPC message and before
 * an optional request context), so an earlier MCP failure quoted in other diagnostics keeps its text. */
const MCP_START_FAILED = /^(?:[^:\n]*: )?mcp-client\(([^)\n]+)\): initial connection or tool synchronization failed(?: \([^)\n]*\))?$/;

function mcpStartFailure(message: string, provider: string) {
  const server = MCP_START_FAILED.exec(message)?.[1];
  if (!server) return null;
  return server === "composio" ? noticeFailure("chat.notice.acpMcpAppsFailed", { provider }) : noticeFailure("chat.notice.acpMcpServerFailed", { server, provider });
}

/** A failure the agent reported as an ordinary reply, already in the words the person reads. */
export class AcpReportedFailure extends Error {
  readonly facts: EngineFailure & { limitResetsAt?: number };
  readonly acpUsageLimit: boolean;

  constructor(facts: EngineFailure & { limitResetsAt?: number }, usageLimit: boolean) {
    super(facts.message);
    this.facts = facts;
    this.acpUsageLimit = usageLimit;
  }
}

/** `code`: how the provider classified the failure. Its error code goes with the account's own wording, and with any
 * failure whose words name no engine failure kind. */
export function acpRuntimeFailure(error: unknown, provider: string, account?: { message?: string; text?: ServerText }, code?: ProviderErrorCode): EngineFailure {
  const coded = code ? { errorCode: providerErrorCode(code) } : {};
  if (account?.message !== undefined) return { message: account.message, text: account.text, ...coded };
  if (error instanceof AcpReportedFailure) return error.facts;
  const message = error instanceof Error ? error.message : String(error);
  // Account wording, when given, wins over the MCP rewrite.
  const mcp = account?.text ? null : mcpStartFailure(message, provider);
  if (mcp) return mcp;
  const failure = { ...coded, ...(engineFailure(provider, message) ?? { message }) };
  const text = account?.text ?? runtimeErrorText(error) ?? failure.text;
  return text ? { ...failure, text } : failure;
}
