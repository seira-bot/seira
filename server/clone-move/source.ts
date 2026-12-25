// The old server's side: what its owner asks for, and the calls to the new server that each step needs. The record alone
// says what holds. A call that got no answer changes nothing here, and every step can be asked for again. Once this server
// has stopped, outgoing.ts copies the data and lets the new one start.
import { z } from "zod";

import { PublicError } from "../public-error.ts";
import { MoveInAddressError, type MoveInAddressRule, moveInFetch, moveInSourceOrigin } from "../workspace-backup-move-in-address.ts";
import type { CloneMove } from "./clone-move.ts";
import { cloneMessage, installationIdentity, verifiedMessage } from "./messages.ts";
import { type Answer, createOutgoingCopy, type OutgoingCopyDeps } from "./outgoing.ts";
import type { CloneSourceView } from "../../shared/clone.ts";
import { NEEDS_ACTION_KINDS } from "../../shared/workspace-backup.ts";
import { isNewerVersion } from "../update-check.ts";

export const CLONE_TARGET_PATH = "/api/clone/target/";
const ASK_MS = 20_000;
/** The new server first lets its engines close, which takes up to a minute. */
const STAGE_ASK_MS = 90_000;
/** The new server stops its own work first, which takes up to two minutes. */
const REVOKE_MS = 150_000;
const RESUME_WAIT_MS = 5_000;
const MAX_ANSWER_BYTES = 64 * 1024;
const MAX_SAID = 400;

const TEXT = {
  unreachable: "The new server didn't answer. Check that it runs and that its address is right, then try again.",
  notAsked: "This server knows no such clone.",
  gone: "The new server doesn't wait for this clone any more. Cancel it and start again.",
  odd: "The new server gave an answer that this server can't use. Update both servers, then try again.",
  older: "The new server runs an older version of Seira than this one. Update it first, then try again.",
  undoing: "You undid this clone already. Undo it again to finish that.",
  letGo: "The new server still waited for the clone that you cancelled. It ends that now. Make a new pairing code there in a moment, then try again.",
  notSaved: "The new server couldn't save how far the clone is. Look for a full disk there, then try again.",
} as const;
/** An address that this server doesn't ask, in the clone's own words. */
const ADDRESS_TEXT: Readonly<Record<MoveInAddressRule, string>> = {
  unreadable: "That is not a server address. Enter it like https://new-server.example.com.",
  "not-https": "The new server's address must use https.",
  credentials: "That address holds a user name or a password. Enter the address without them.",
  "not-public": "That address is not a public internet address. The new server needs one.",
  "not-found": TEXT.unreachable,
  "resolves-private": "The new server's name points to a private or local address. It needs a public one.",
  redirect: "The new server sends its visitors to another address. Enter that address.",
};

export interface CloneSourceDeps {
  move: Pick<CloneMove, "source" | "refusal">;
  host: { busy(): boolean; rest(): Promise<boolean>; waitsFor(): string[]; automations(): string[]; finish(): Promise<void> };
  /** This server's version. */
  version: string;
  data: Pick<OutgoingCopyDeps, "exportData" | "removeExport">;
  /** Why this server can't take part, in a sentence, or null. */
  problem(): string | null;
  /** Runs `work` while no update and no restart is under way. */
  whileIdle<T>(work: () => Promise<T>): Promise<T>;
  fetch?: typeof fetch;
  askMs?: number;
  pause?: OutgoingCopyDeps["pause"];
}

async function textOf(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of (response.body ?? []) as AsyncIterable<Uint8Array>) {
    bytes += chunk.length;
    if (bytes > MAX_ANSWER_BYTES) throw new Error("the answer is too long");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const errorBody = z.object({ error: z.string().min(1) });
const plain = (text: string) => text.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim().slice(0, MAX_SAID);

export function createCloneSource({ move, host, version, data, problem, whileIdle, fetch: ask = moveInFetch(), askMs = ASK_MS, pause }: CloneSourceDeps) {
  let last: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const next = last.then(work, work);
    last = next.catch(() => {});
    return next;
  };

  const call: OutgoingCopyDeps["call"] = async (address, step, body, { ms = askMs, signal, part } = {}) => {
    try {
      const late = AbortSignal.timeout(ms);
      const response = await ask(`${address}${CLONE_TARGET_PATH}${step}`, {
        method: "POST", signal: signal ? AbortSignal.any([signal, late]) : late,
        headers: { "accept-encoding": "identity", ...(part ? { "content-type": "application/octet-stream", authorization: `Bearer ${part.token}` } : { "content-type": "application/json" }) },
        body: part ? new Uint8Array(part.bytes) : JSON.stringify(body),
      });
      if (response.status === 507) return { got: "nothing", said: TEXT.notSaved };
      const text = await textOf(response);
      let read: unknown;
      try {
        read = JSON.parse(text);
      } catch {
        return response.status < 500 ? { got: "nothing", odd: true } : { got: "nothing" };
      }
      if (response.status === 200) return { got: "answer", body: read };
      const said = errorBody.safeParse(read);
      // A proxy in front of a server that is down answers for it.
      return response.status < 500 && said.success ? { got: "refusal", said: plain(said.data.error), status: response.status } : { got: "nothing" };
    } catch (error) {
      return error instanceof MoveInAddressError && error.rule !== "not-found" ? { got: "nothing", said: ADDRESS_TEXT[error.rule] } : { got: "nothing" };
    }
  };
  const outgoing = createOutgoingCopy({ move, call, ...data, ...(pause ? { pause } : {}) });
  const why = (answer: Answer) => answer.got === "nothing" ? answer.said ?? (answer.odd ? TEXT.odd : TEXT.unreachable) : answer.got === "refusal" ? `The new server refused: ${answer.said}` : undefined;
  /** The answer in its one right shape; every other one is a sentence for the person. */
  function wanted<T>(answer: Answer, shape: z.ZodType<T>): T {
    if (answer.got !== "answer") throw new PublicError(why(answer)!, answer.got === "nothing" ? 502 : 409);
    const read = shape.safeParse(answer.body);
    if (!read.success) throw new PublicError(TEXT.odd, 502);
    return read.data;
  }
  const needs = z.array(z.object({ kind: z.enum(NEEDS_ACTION_KINDS), count: z.number().int().positive() })).max(NEEDS_ACTION_KINDS.length);
  const targetStatus = z.object({ state: z.string().max(20), staged: cloneMessage.optional(), needs: needs.optional() });
  const known = (operation: string) => {
    const source = move.source.current();
    if (source?.operation !== operation) throw new PublicError(TEXT.notAsked, 404);
    if (!source.address) throw new PublicError(TEXT.notAsked, 404);
    return { ...source, address: source.address };
  };

  async function view(said?: Answer): Promise<CloneSourceView | null> {
    const source = move.source.current();
    if (!source) return null;
    const open = source.state === "reserved" || source.state === "frozen";
    const answer = !open || !source.address ? null : await call(source.address, "status", { operation: source.operation });
    const read = answer?.got === "answer" ? targetStatus.safeParse(answer.body).data : undefined;
    const target = answer && (answer.got === "answer" ? read?.state ?? "unreachable" : answer.got === "refusal" ? "unknown" : "unreachable");
    // Read again: the call above took its time.
    const now = move.source.current() ?? source, sending = outgoing.view();
    const kept = now.state === "frozen" && now.committed === true, committed = kept || (now.state === "frozen" && target === "committed");
    // The copy gave up before it could hear this. It looks once more, tidies up and keeps it.
    if (committed && !kept && now.state === "frozen" && !now.undoing && now.address) outgoing.start(now.operation, now.address);
    const wrong = (said && why(said)) ?? (now.state === "frozen" && !committed ? sending.problem : null);
    return {
      operation: now.operation, state: now.state, address: now.address ?? null, target,
      ...(now.state === "frozen" && now.undoing ? { undoing: true as const } : {}),
      ...(committed ? { committed: true as const } : {}),
      ...(wrong ? { problem: wrong } : {}),
      ...(now.state === "frozen" && !now.undoing && !committed && sending.canLeaveOut ? { canLeaveOut: true as const } : {}),
      waitsFor: now.state === "reserved" ? host.waitsFor() : [],
      copy: now.state === "frozen" && !committed ? sending.copy : null, needs: read?.needs ?? [],
    };
  }

  /** The new server may still wait for a clone that was cancelled here while it couldn't hear that. The word for it can
   * be signed only until another clone takes its place in the record. */
  async function letGo(address: string, operation: string): Promise<void> {
    const status = await call(address, "status", { operation });
    if (status.got === "refusal") return;
    if (wanted(status, targetStatus).state !== "staged") return;
    wanted(await call(address, "cancel", { operation, cancel: move.source.cancel(operation) }), z.object({ state: z.literal("expired") }));
    throw new PublicError(TEXT.letGo, 409);
  }

  const reserve = (typed: string, code: string) => inTurn(async () => {
    const said = problem();
    if (said) throw new PublicError(said, 409);
    const place = moveInSourceOrigin(typed);
    if (!("origin" in place)) throw new PublicError(ADDRESS_TEXT[place.rule], 400);
    const address = place.origin;
    const before = move.source.current();
    if (before && !["reserved", "cancelled", "resumed"].includes(before.state)) throw new PublicError("This server is being cloned already. Undo that first.", 409);
    if (move.refusal()) throw new PublicError(move.refusal()!, 409);
    const { identity, grant: value, version: theirs } = wanted(await call(address, "open", { code }), z.object({ identity: installationIdentity, grant: z.string().min(20).max(200), version: z.string().max(100) }));
    // It would refuse the data, and only after this server had stopped for it.
    if (isNewerVersion(version, theirs)) throw new PublicError(TEXT.older, 409);
    if (before?.state === "cancelled") {
      if (before.target.installation === identity.installation && before.target.key === identity.key) await letGo(address, before.operation);
      // Another new server: the first one hears it once more, and otherwise ends it by itself in half a day.
      else if (before.address) await call(before.address, "cancel", { operation: before.operation, cancel: move.source.cancel(before.operation) });
    }
    // The same clone goes on after a lost answer or a restart. Another one needs this one cancelled first.
    const same = before?.state === "reserved" && before.address === address && before.target.installation === identity.installation && before.target.key === identity.key;
    const operation = same ? before.operation : move.source.reserve(identity, address).operation;
    const { source, target } = move.source.current()!;
    const answer = await call(address, "stage", { grant: value, operation, source }, { ms: Math.max(askMs, STAGE_ASK_MS) });
    // It said no, so it holds nothing for this clone.
    if (answer.got === "refusal" && !same) move.source.cancel(operation);
    const { staged } = wanted(answer, z.object({ staged: cloneMessage }));
    if (!verifiedMessage("staged", { operation, source, target }, staged)) throw new PublicError(TEXT.odd, 502);
    return (await view())!;
  });

  /** `leaveOut`: go on without the files that can't be exported. It holds until this clone ends. */
  const confirm = (operation: string, leaveOut = false) => inTurn(async () => {
    const source = known(operation);
    if (source.state === "frozen" && source.undoing) throw new PublicError(TEXT.undoing, 409);
    if (source.state !== "frozen") {
      if (source.state !== "reserved") throw new PublicError("That step of the move is no longer possible.", 409);
      const said = problem();
      if (said) throw new PublicError(said, 409);
      const { state, staged } = wanted(await call(source.address, "status", { operation }), targetStatus);
      if (state !== "staged" || !staged) throw new PublicError(TEXT.gone, 409);
      await whileIdle(async () => {
        await host.rest();
        if (host.busy()) throw new PublicError(`This server is still at work (${host.waitsFor().join(", ")}). Try again when that is done.`, 409);
        move.source.freeze(operation, { staged, busy: host.busy, automations: host.automations });
      });
    }
    if (leaveOut) move.source.note(operation, "leaveOut");
    outgoing.start(operation, source.address, leaveOut || (source.state === "frozen" && source.leaveOut === true));
    return (await view())!;
  });
  /** Goes on with a copy that a restart cut off. The owner confirmed it, and until its end neither server works. */
  const goOn = () => {
    let source: ReturnType<typeof move.source.current>;
    try { source = move.source.current(); } catch { return; }
    if (source?.state === "frozen" && !source.undoing && !source.committed && source.address) outgoing.start(source.operation, source.address, source.leaveOut === true);
  };

  /** `refusal`: why this person may not start this server again. Cancelling a clone that never stopped it needs no more. */
  const undo = (operation: string, refusal: string | null = null) => inTurn(async () => {
    const source = known(operation);
    if (refusal && source.state !== "reserved" && source.state !== "cancelled") throw new PublicError(refusal, 403);
    if (source.state === "reserved" || source.state === "cancelled") {
      // This server is free from here, whatever the new one answers: that one waits until it hears this, or half a day.
      const answer = await call(source.address, "cancel", { operation, cancel: move.source.cancel(operation) });
      return (await view(answer.got === "nothing" ? answer : undefined))!;
    }
    if (source.state === "frozen") {
      const request = move.source.undo(operation);
      outgoing.stop(operation);
      const answer = await call(source.address, "revoke", { operation, request }, { ms: Math.max(askMs, REVOKE_MS) });
      const proof = answer.got === "answer" ? z.object({ stopped: cloneMessage }).safeParse(answer.body).data?.stopped : undefined;
      if (!proof) return (await view(answer.got === "answer" ? { got: "nothing", said: TEXT.odd } : answer))!;
      move.source.resume(operation, proof);
    }
    if (move.source.state(operation) === "resuming") {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([host.finish(), new Promise<void>((resolve) => { timer = setTimeout(resolve, RESUME_WAIT_MS); })]).finally(() => clearTimeout(timer));
    }
    return (await view())!;
  });

  return { view: () => view(), reserve, confirm, undo, goOn };
}

export type CloneSource = ReturnType<typeof createCloneSource>;
