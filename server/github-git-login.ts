import type { ApprovalMode } from "../shared/approval-mode.ts";
import { homeProgramsDistrusted, serverMayRunFrom } from "./bot-box/program-trust.ts";
import { findCliCandidates, runnableFile, userHome } from "./env-path.ts";

/** What a git command needs to sign in. `git` goes before the command, `env` is added to its environment. */
export interface GitLogin { git: string[]; env: NodeJS.ProcessEnv }

// gh reads its sign-in from its config folder or from the system keyring, which these names lead to.
const GH_ENV = ["GH_CONFIG_DIR", "XDG_CONFIG_HOME", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "APPDATA", "LOCALAPPDATA", "USERPROFILE", "SYSTEMROOT"];

// Security: the folder list is checked once and kept, and a link in a trusted folder can lead to a file a boxed bot writes.
function mayRun(path: string): boolean {
  const real = runnableFile(path);
  return real !== null && serverMayRunFrom(path) && serverMayRunFrom(real);
}

function isGithub(origin: string): boolean {
  try {
    const url = new URL(origin);
    return url.protocol === "https:" && url.hostname === "github.com" && url.port === "" && !url.username && !url.password;
  } catch { return false; }
}

/**
 * Lets one git command use the sign-in that gh keeps for github.com on this computer; null for any other origin, or
 * when the server may not run a gh it finds.
 * Security: git gives the sign-in to https://github.com only, and asks gh for it itself, so the server never reads the
 * token. A caller uses this only for a bot that can run gh on this computer, or the server would reach a repository for
 * a bot that cannot.
 */
export function githubGitLogin(origin: string, find: () => string[] = () => findCliCandidates("gh"), source: NodeJS.ProcessEnv = process.env): GitLogin | null {
  if (!isGithub(origin) || homeProgramsDistrusted()) return null;
  const gh = find().find(mayRun);
  if (!gh) return null;
  const env: NodeJS.ProcessEnv = { SEIRA_GH: gh, SEIRA_GH_HOME: userHome(source), GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" };
  for (const key of GH_ENV) if (source[key]) env[key] = source[key];
  return { git: ["-c", `credential.https://github.com.helper=!HOME="$SEIRA_GH_HOME" "$SEIRA_GH" auth git-credential`], env };
}

/** Security: the server signs in to GitHub for a bot's task folder only at a level where the bot runs commands without
 * asking you (Ask when it matters, Full access). Ask and Edit files freely ask before each command, and Custom is the person's
 * own rules, which the server cannot read, so all three get none. */
export function levelMayUseGithubSignIn(level: ApprovalMode): boolean {
  return level === "auto" || level === "full";
}
