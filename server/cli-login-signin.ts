import { hostname } from "node:os";

import { cloudOriginFor } from "../electron/cloud-signin.mjs";
import type { CompanionAccountService, CompanionAccountState } from "../electron/companion-account-service.mjs";
import { CLAIM_TOKEN, endInstallClaimSession, installClaimMessage, redeemInstallClaim } from "../electron/install-claim-redeem.mjs";
import { cliCommand } from "./cli-invocation.ts";
import { CODE_ATTEMPTS, readClaimLine, readCodeLine, type LoginEvents } from "./cli-login-events.ts";

interface SignInIo {
  error(line: string): void;
  ask(question: string): Promise<string>;
}

export interface SignInRequest {
  claim?: boolean;
  email?: string;
  events?: LoginEvents;
  io: SignInIo;
  /** The account this machine is signed in to now; a claim of another account is refused. */
  signedInEmail: string | null;
  appVersion: string | undefined;
  service: Pick<CompanionAccountService, "requestCode" | "verifyCode">;
}

export type SignInResult = { email: string; state: CompanionAccountState } | { exitCode: number };

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const failed = (io: SignInIo, line: string): SignInResult => { io.error(line); return { exitCode: 1 }; };

async function signInWithClaim({ events, io, signedInEmail, appVersion, service }: SignInRequest): Promise<SignInResult> {
  if (!events) return failed(io, "--claim reads the install command from standard input.");
  const given = await readClaimLine(events);
  if (given === null) return failed(io, "No install command was given.");
  if (!CLAIM_TOKEN.test(given)) return failed(io, "That install command does not look right. Make a new one in the Seira app.");
  const origin = cloudOriginFor(process.env);
  let redeemed;
  try {
    redeemed = await redeemInstallClaim({ origin, token: given, identity: { deviceName: hostname(), platform: process.platform, appVersion } });
  } catch (error) {
    return failed(io, installClaimMessage(error));
  }
  events.claimKey?.(redeemed.eventKey);
  const email = redeemed.account.email;
  if (signedInEmail && signedInEmail.toLowerCase() !== email.toLowerCase()) {
    await endInstallClaimSession({ origin, accessToken: redeemed.accessToken });
    return failed(io, "This server is already signed in to another Seira account. Make the command in the Seira app while signed in to that account.");
  }
  try {
    return { email, state: await service.verifyCode(email, null, { accountToken: redeemed.accessToken, user: redeemed.account }) };
  } catch (error) {
    return failed(io, `sign-in failed: ${message(error)}`);
  }
}

async function signInWithCode({ email: given, events, io, service }: SignInRequest): Promise<SignInResult> {
  const email = (given ?? (events ? "" : await io.ask("Email for your Seira account: "))).trim();
  if (!email) return failed(io, `an email address is needed: ${cliCommand("login --email you@example.com")}`);
  try {
    await service.requestCode(email);
  } catch (error) {
    return failed(io, `could not send a sign-in code: ${message(error)}`);
  }
  if (!events) {
    const code = (await io.ask(`Enter the 8-digit code we emailed to ${email}: `)).trim();
    try {
      return { email, state: await service.verifyCode(email, code) };
    } catch (error) {
      return failed(io, `sign-in failed: ${message(error)}`);
    }
  }
  for (let attempt = 1; attempt <= CODE_ATTEMPTS; attempt += 1) {
    events.ask(email);
    const code = await readCodeLine(events);
    if (code === null) return failed(io, "No sign-in code was given.");
    try {
      return { email, state: await service.verifyCode(email, code) };
    } catch (error) {
      io.error(`sign-in failed: ${message(error)}`);
    }
  }
  return { exitCode: 1 };
}

/** `seira login`: the one-use install command of the Seira app with --claim, else an emailed code. */
export function signInAccount(request: SignInRequest): Promise<SignInResult> {
  return request.claim ? signInWithClaim(request) : signInWithCode(request);
}
