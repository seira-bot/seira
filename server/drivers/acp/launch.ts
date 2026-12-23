// How an ACP agent's process starts, when its support resolves it just before use.
import { noticeFailure, type ChatNoticeKey } from "../../chat-notices.ts";
import type { ServerText } from "../../../shared/server-text.ts";
import type { SendTurnInput } from "../../contracts.ts";
import type { BoxSpawnOptions } from "../../procs.ts";

export interface AcpLaunch {
  command: string;
  args?: string[];
  env?: Record<string, string | undefined>;
  ro?: readonly string[];
  /** The account's own folder below the data folder, which the bot box then has. */
  instanceHome?: string;
  /** Variables of `env` the box passes on though its allow-list does not name them. */
  allowEnv?: readonly string[];
  /** Files and folders of the server's HOME the box must not show. */
  hide?: readonly string[];
  /** Never start outside the bot box. */
  boxOnly?: boolean;
  /** Called right before the process starts, or a running one is used again, with no await in between. Throws to refuse. */
  confirm?(): void;
}

/** The turn a launch is for. `background`: a one-shot text call instead, with text of these conversations. */
export type AcpLaunchTurn = Pick<SendTurnInput, "threadId" | "resumeCursor" | "freshStart" | "carriesEarlier"> & { background?: { conversations?: readonly string[] } };

/** A refusal in the chat's own words, which also ends the conversation's running process. */
export class AcpLaunchRefused extends Error {
  readonly text: ServerText;
  constructor(key: ChatNoticeKey) {
    const { message, text } = noticeFailure(key);
    super(message);
    this.text = text;
  }
}

export function launchBox(launch: AcpLaunch, allowEnv: readonly string[]): Exclude<BoxSpawnOptions["box"], boolean | undefined> {
  return {
    allowEnv: [...allowEnv, ...(launch.allowEnv ?? [])], ro: launch.ro,
    ...(launch.instanceHome ? { instanceHome: launch.instanceHome } : {}),
    ...(launch.hide ? { hide: launch.hide } : {}),
    ...(launch.boxOnly ? { required: true } : {}),
  };
}
