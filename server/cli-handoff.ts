import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { cliCommand } from "./cli-invocation.ts";
import { CLOUD_PAIRING_PATH } from "./cloud-home.ts";
import { ensurePrivateDir } from "./data-dir.ts";
import { hostedWorkspaceConfigured } from "./enterprise.ts";
import { ownerHandoffFiles } from "./owner-handoff.ts";

export const HANDOFF_USAGE = `seira handoff status [--data-dir DIR]
seira handoff place [--new-owner] [--end-sessions] [--data-dir DIR] [--port N]
seira handoff remove [--end-sessions] [--data-dir DIR] [--port N]

Lets a dashboard that manages this server open it in your browser with one
click. The two share a key. Run this as the user that runs the server.

status  whether a key is here, for whom, and for which address
place   puts a key here, or replaces it. Reads the key record as JSON from
        standard input, never from an argument
remove  removes the key. The dashboard cannot put it back

--end-sessions  also sign out the browsers that the dashboard opened
--new-owner     this server now belongs to somebody else: ends every sign-in,
                paired device, access token and passkey, empties the sign-in
                list, and signs out of the previous owner's tunnel account.
                Bots, chats and AI accounts stay
--port N        the running server's port (default 8799)`;

export interface HandoffCliDeps {
  io?: { log(line: string): void; error(line: string): void };
  env?: NodeJS.ProcessEnv;
  stdin?: () => Promise<string>;
  /** Whether the server on this port uses this data folder. */
  running(port: number, dataDir: string): Promise<boolean>;
  /** A request to the server on this machine; rejects when none answers. */
  api(port: number, path: string, init?: { method?: string }): Promise<{ status: number; body: any }>;
  tunnelAccount(dataDir: string): { email: string | null } | { unreadable: string };
  /** 0 once this machine has left its tunnel account. */
  logout(dataDir: string): Promise<number>;
}

interface Args { command: "status" | "place" | "remove"; dataDir: string; port: number; newOwner: boolean; endSessions: boolean }

export function parseHandoffArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): Args | { help: true } | { error: string } {
  if (argv.includes("--help") || argv.includes("-h")) return { help: true };
  const [command, ...rest] = argv;
  if (command !== "status" && command !== "place" && command !== "remove") return { error: "say what to do: status, place or remove" };
  const args: Args = { command, dataDir: env.SEIRA_DATA_DIR || join(homedir(), ".seira"), port: Number(env.SEIRA_PORT || 8799), newOwner: false, endSessions: false };
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === "--new-owner" && command === "place") args.newOwner = true;
    else if (arg === "--end-sessions" && command !== "status") args.endSessions = true;
    else if (arg === "--data-dir" || arg === "--port") {
      const value = rest[(index += 1)];
      if (value === undefined || value.startsWith("--")) return { error: `${arg} needs a value` };
      if (arg === "--port") args.port = Number(value);
      else args.dataDir = resolve(value);
    } else return { error: arg.startsWith("--") ? `unknown argument "${arg}"` : "unknown argument; the key is read from standard input, never from an argument" };
  }
  if (!Number.isInteger(args.port) || args.port < 1 || args.port > 65_535) return { error: "--port must be 1-65535" };
  return args;
}

const readStdin = async () => {
  let text = "";
  for await (const chunk of process.stdin) {
    text += String(chunk);
    if (text.length > 8192) break;
  }
  return text;
};

/** The server reads the key only as its own user, so a file that root wrote would be ignored. */
function anotherUsersFolder(dataDir: string): boolean {
  if (!process.getuid) return false;
  try { return statSync(dataDir).uid !== process.getuid(); } catch { return false; }
}

export async function runHandoffCli(argv: string[], deps: HandoffCliDeps): Promise<number> {
  const { io = console, env = process.env } = deps;
  const args = parseHandoffArgs(argv, env);
  if ("help" in args) { io.log(HANDOFF_USAGE); return 0; }
  if ("error" in args) { io.error(`${args.error}\n\n${HANDOFF_USAGE}`); return 2; }
  if (env.SEIRA_CLOUD_ROLE || hostedWorkspaceConfigured(env)) { io.error("this server is managed for you; it takes no key here"); return 1; }
  const files = ownerHandoffFiles(args.dataDir), before = files.read();

  if (args.command === "status") {
    if (before.file === "absent") io.log("no key: no dashboard can open this server");
    else if (!before.record) io.log(`${files.keyFile} is ignored: it is not a key record that only its owner can read`);
    else {
      io.log(`a key is here for ${before.record.owner.email}, at ${before.record.address}`);
      if (before.ownerId !== before.record.owner.id) io.log("the server has not taken over the new owner yet; if it runs, its log says why");
      if (before.off) io.log("an admin turned it off");
    }
    return 0;
  }
  if (anotherUsersFolder(args.dataDir)) { io.error(`${args.dataDir} belongs to another user; run this as the user that runs the server`); return 1; }

  /** False when no server with this data folder answers: another one on the port must not be asked to end sign-ins. */
  const running = () => deps.running(args.port, args.dataDir).catch(() => false);
  /** Any request to the signed route makes a running server look at the key again at once. */
  const tell = async () => (await running()) && deps.api(args.port, CLOUD_PAIRING_PATH).then(() => true, () => false);
  const endSessions = async (): Promise<number> => {
    const listed = (await running()) ? await deps.api(args.port, "/api/auth/sessions").catch(() => null) : null;
    const later = `sign them out in Settings → Phone & devices, or with ${cliCommand("devices revoke ID")}`;
    if (listed?.status !== 200 || !Array.isArray(listed.body?.sessions)) {
      if (args.endSessions) io.error(`could not reach the sign-ins of the running server; ${later}`);
      else io.log(`browsers that the dashboard opened stay signed in; ${later}`);
      return args.endSessions ? 1 : 0;
    }
    const opened = (listed.body.sessions as Array<{ id: string; owner?: string }>).filter((session) => session.owner);
    if (!opened.length) {
      if (args.endSessions) io.log("the dashboard has no browser sign-in open here");
      return 0;
    }
    if (!args.endSessions) {
      io.log(`${opened.length} browser sign-in${opened.length === 1 ? "" : "s"} that the dashboard opened stay${opened.length === 1 ? "s" : ""} open; to end them, run this again with --end-sessions, or ${later}`);
      return 0;
    }
    let left = 0;
    for (const { id } of opened) if ((await deps.api(args.port, `/api/auth/sessions/${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => null))?.status !== 200) left += 1;
    if (left) { io.error(`${left} browser sign-ins could not be ended; ${later}`); return 1; }
    io.log(`ended ${opened.length} browser sign-in${opened.length === 1 ? "" : "s"} that the dashboard opened`);
    return 0;
  };

  if (args.command === "remove") {
    files.remove();
    await tell();
    io.log(before.file === "absent" ? "no key was here" : "the key is gone: the dashboard can no longer open this server");
    return endSessions();
  }

  const { replacesOwner: _given, ...record } = files.parse(await (deps.stdin ?? readStdin)()) ?? {};
  if (!("key" in record)) { io.error("standard input holds no key record; see docs/self-hosting.md, \"Open this server from a dashboard\""); return 1; }
  const changing = before.ownerId !== null && before.ownerId !== record.owner.id;
  if (changing && !args.newOwner) { io.error("this key is for another owner than the one this server has. If the server changed hands, run this again with --new-owner: it ends every sign-in of the previous owner"); return 1; }
  if (args.newOwner && !changing) { io.error(before.ownerId === null ? "this server has no owner on record, so nothing would be ended. Leave out --new-owner, and check who can sign in under Settings → People and Settings → Phone & devices" : "this key is for the same owner; leave out --new-owner"); return 1; }
  if (changing && before.record?.owner.id === before.ownerId && before.record?.key === record.key) { io.error("a new owner needs a new key"); return 1; }
  if (changing) {
    const held = deps.tunnelAccount(args.dataDir);
    if ("unreadable" in held) { io.error(`${held.unreadable} exists but could not be read, so nothing was changed. Fix or remove it, then try again`); return 1; }
    const account = held.email;
    if (account && account.toLowerCase() !== record.owner.email.toLowerCase() && await deps.logout(args.dataDir) !== 0) {
      io.error("the previous owner's tunnel account is still signed in here, so nothing was changed; try again");
      return 1;
    }
  }
  ensurePrivateDir(args.dataDir);
  files.place({ ...record, ...(changing ? { replacesOwner: before.ownerId! } : {}) });
  const told = await tell();
  io.log(`the key is here for ${record.owner.email}, at ${record.address}`);
  if (!changing) return args.endSessions || (before.file === "read" && before.record?.key !== record.key) ? endSessions() : 0;
  if (files.read().ownerId === record.owner.id) {
    files.place(record); // The change of owner is done; without its mark a lost choice file starts no second one.
    io.log("every sign-in of the previous owner has ended");
    return 0;
  }
  io.log(told
    ? "the sign-ins of the previous owner are NOT ended yet: see the server's log. A sign-in list in SEIRA_SIGNIN_EMAILS or SEIRA_SIGNIN_MEMBER_EMAILS must be removed first"
    : "the server ends the sign-ins of the previous owner when it next starts, or within a minute if it runs on another port");
  return told ? 1 : 0;
}
