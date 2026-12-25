// Which OpenCode a turn starts: OpenCode 1 does not start with the configuration that gives OpenCode 2 its folder rules.
import type { ChildProcess } from "node:child_process";

import { cliVersionProbe } from "../../cli-version-probe.ts";
import { findCliCandidates } from "../../env-path.ts";
import { settledFileStamp } from "../../settled-file.ts";

type Env = Record<string, string | undefined>;

/** OpenCode 1 (1.18.35, 1.19.6) prints "1.19.6" for `--version` and gives the same in its initialize answer. OpenCode 2
 * (2.2.5, 2.5.1, 2.6.7) prints "opencode v2.6.7" and answers "2.6.7". */
const OPENCODE_1 = /^1\.\d+\.\d+(?:[-+][\w.+-]+)?$/u;

/** The program at one CLI path. It remembers which turn environments were made for OpenCode 1. */
export class OpenCodeProgram {
  readonly #cli: string;
  /** Each turn environment made for OpenCode 1, with the file that answered so. */
  readonly #madeFor1 = new WeakMap<Env, string>();
  #known: { file: string; is1: Promise<boolean> } | null = null;
  #answers = 0;

  constructor(cli: string) {
    this.#cli = cli;
  }

  /** Whether a turn with `env` starts OpenCode 1. The answer holds until PATH finds another copy or the file changes.
   * Security: a version that cannot be read counts as OpenCode 2. OpenCode 1 refuses that configuration at start, so no
   * turn runs without its folder rules. */
  async startsOpenCode1(env: Env): Promise<boolean> {
    const path = findCliCandidates(this.#cli, env.PATH ?? "")[0];
    const stamp = path === undefined ? null : settledFileStamp(path);
    const file = `${path}\0${stamp}`;
    const held = stamp !== null && this.#known?.file === file ? this.#known : { file, is1: this.#read(env) };
    this.#known = held;
    const is1 = await held.is1;
    if (is1) this.#madeFor1.set(env, file);
    return is1;
  }

  async #read(env: Env): Promise<boolean> {
    // A probe of its own: a shared one answers a failed check with the version it read before the file changed.
    const answer = await cliVersionProbe(this.#cli)(env);
    if ("version" in answer) return OPENCODE_1.test(answer.version);
    this.#known = null;
    return false;
  }

  madeFor1(env: Env): boolean {
    return this.#madeFor1.has(env);
  }

  /** Security: one file can start several versions (the shim of a version manager), so the process itself has the last
   * word. One that got OpenCode 1's environment and names another version opens no session. The next turn takes that
   * answer, because `--version` can go on naming OpenCode 1 where the shim chooses by folder. */
  accept(initializeResult: unknown, env: Env): void {
    this.#answers += 1;
    const version = (initializeResult as { agentInfo?: { version?: unknown } } | null)?.agentInfo?.version;
    const file = this.#madeFor1.get(env);
    if (file === undefined || typeof version !== "string" || OPENCODE_1.test(version)) return;
    this.#known = { file, is1: Promise.resolve(false) };
    throw Object.assign(new Error("OpenCode changed to another version while it started. Send your message again."), { acpSessionFailure: true });
  }

  /** A process that ends with an error before any process answers may be another version than the one last read, so the
   * next turn reads it again. A later end says nothing: Windows gives an error code for each process that Seira ends. */
  watch(child: ChildProcess): void {
    const answers = this.#answers;
    child.once("exit", (code) => { if (code && this.#answers === answers) this.#known = null; });
  }
}
