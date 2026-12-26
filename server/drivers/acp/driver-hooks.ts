// What a driver may ask of the shared ACP runtime beyond its protocol answers. Only a driver that sets one of these
// changes behaviour.
import type { ChildProcess } from "node:child_process";

import type { AcpHost } from "./host.ts";

export interface AcpDriverHooks {
  /** An agent that asks for a sign-in no turn can give. Its turns fail at once with `loginNote`, its process is closed
   * and `required` is told, instead of the turn waiting on a sign-in nobody sees. */
  signInRequest?: {
    /** Whether a whole stderr line announces the request. */
    stderrLine(line: string): boolean;
    /** Whether a request's error means the same. */
    rpcError(error: unknown): boolean;
    required(instanceId: string): void;
  };
  /** Every agent process the driver starts for turns. */
  processStarted?(child: ChildProcess, instanceId: string): void;
  /** The agent's initialize answer, with the environment its process started with, before any session. A throw refuses
   * the process for every thread; with `acpSessionFailure` on the error, the turn also closes it. */
  acceptAgent?(initializeResult: unknown, env: Record<string, string | undefined>): void;
  /** Called before an earlier session opens, with the environment of its process. What it returns joins the parameters. A
   * throw opens a new session instead. */
  acceptSession?(session: { sessionId: string; cwd: string }, env: Record<string, string | undefined>,
    ask: (method: string, params: unknown) => Promise<unknown>): Promise<Record<string, unknown>>;
  /** Called at the end of a turn, before its last events. `byItself`: nobody stopped it, and it did not fail. */
  turnEnded?(sessionId: string, byItself: boolean): void;
  /** Extra session/new, session/load and session/resume parameters, from the agent's initialize answer and the environment
   * of its process. */
  sessionSetupParams?(initializeResult: unknown, env: Record<string, string | undefined>, cwd: string): Record<string, unknown>;
  /** The `clientInfo` of initialize, for an agent that reads it; the app's own name when unset or undefined. */
  clientInfo?(instanceId: string): { name: string; version: string } | undefined;
  /** Called before each session/prompt. The check it returns gets that prompt's result and names the failure the agent
   * reported as an ordinary reply, which then fails the turn. Neither may throw. */
  promptOutcome?(instanceId: string, sessionId: string): Promise<(result: unknown) => Promise<Error | undefined>>;
}

const MAX_LINE_CHARS = 64 * 1024;

export class SignInRequests {
  readonly #asked = new WeakSet<AcpHost>();
  readonly #support: AcpDriverHooks & { loginNote: string };
  readonly #instanceId: string;

  constructor(support: AcpDriverHooks & { loginNote: string }, instanceId: string) {
    this.#support = support;
    this.#instanceId = instanceId;
  }

  #error(): Error {
    return Object.assign(new Error(this.#support.loginNote), { acpSignInRequired: true });
  }

  watch(host: AcpHost): void {
    this.#support.processStarted?.(host.child, this.#instanceId);
    const request = this.#support.signInRequest;
    if (!request) return;
    let partial = "";
    host.child.stderr.on("data", (chunk: string | Buffer) => {
      const lines = (partial + String(chunk)).split("\n");
      partial = lines.pop() ?? "";
      if (partial.length > MAX_LINE_CHARS) partial = "";
      if (this.#asked.has(host) || !lines.some((line) => request.stderrLine(line.replace(/\r$/u, "")))) return;
      this.#asked.add(host);
      host.draining = true;
      request.required(this.#instanceId);
      for (const link of host.links) link.failAll(this.#error());
    });
  }

  /** A rejection for any further request to a process that asked; null for every other process. */
  refused(host: AcpHost): Promise<never> | null {
    return this.#asked.has(host) ? Promise.reject(this.#error()) : null;
  }

  is(error: unknown): boolean {
    return (error as { acpSignInRequired?: unknown } | null)?.acpSignInRequired === true;
  }

  /** The sign-in failure `error` stands for, or null when it is some other failure. */
  asked(error: unknown): Error | null {
    if (this.is(error)) return error as Error;
    if (!this.#support.signInRequest?.rpcError(error)) return null;
    this.#support.signInRequest.required(this.#instanceId);
    return this.#error();
  }
}
