import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import { MoveInAddressError } from "../workspace-backup-move-in-address.ts";
import { createCloneMove } from "./clone-move.ts";
import { createCloneSource } from "./source.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function installation(name: string) {
  const dataDir = mkdtempSync(join(tmpdir(), "clone-source-"));
  dirs.push(dataDir);
  writeFileSync(join(dataDir, "environment-id"), name);
  return createCloneMove({ dataDir, installation: name });
}
type Reply = Response | Error;
function old(answers: Record<string, (body: any) => Reply>, move = installation("old"), leftOut: boolean[] = []) {
  const asked: string[] = [];
  const source = createCloneSource({
    move, problem: () => null, whileIdle: (work) => work(), version: "1.2.3",
    data: { exportData: (_operation, _password, _signal, leaveOut) => { leftOut.push(leaveOut); return new Promise(() => {}); }, removeExport: () => {} },
    host: { busy: () => false, rest: async () => true, waitsFor: () => [], automations: () => [], finish: async () => {} },
    fetch: (async (url: string, { body }: { body: string }) => {
      const step = url.split("/").at(-1)!;
      asked.push(step);
      const answer = answers[step]!(JSON.parse(body));
      if (answer instanceof Error) throw answer;
      return answer;
    }) as unknown as typeof fetch,
  });
  return { move, source, asked };
}
const says = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

it("says in its own words why it doesn't ask an address", async () => {
  const { source, asked } = old({});
  await expect(source.reserve("http://new.example.com", "code")).rejects.toThrow("must use https");
  await expect(source.reserve("https://10.0.0.8", "code")).rejects.toThrow("not a public internet address");
  expect(asked).toEqual([]);
  const { source: other } = old({ open: () => new MoveInAddressError("resolves-private") });
  await expect(other.reserve("https://new.example.com", "code")).rejects.toThrow("The new server's name points to a private or local address");
});

it("passes on that the new server couldn't save, and keeps the clone", async () => {
  const target = installation("new");
  const { source, move } = old({ open: () => says(200, { identity: target.identity(), grant: "g".repeat(43), version: "1.2.3" }), stage: () => says(507, { error: "Disk /srv/x is full" }) });
  const failed = source.reserve("https://new.example.com", "code");
  await expect(failed).rejects.toThrow("Look for a full disk there");
  expect(move.source.current()?.state).toBe("reserved");
});

it("cancels here first, and tells the new server again when it is asked again", async () => {
  const target = installation("new");
  let up = false;
  const { source, move, asked } = old({
    open: () => says(200, { identity: target.identity(), grant: "g".repeat(43), version: "1.2.3" }),
    stage: ({ operation, source: from }) => says(200, { staged: target.target.stage({ operation, source: from, expiresAt: Date.now() + 60_000, busy: () => false }) }),
    status: ({ operation }) => says(200, { state: target.target.state(operation) }),
    cancel: ({ operation, cancel }) => {
      if (!up) return new Error("connection refused");
      target.target.cancel(operation, cancel);
      return says(200, { state: "expired" });
    },
  });
  const { operation } = await source.reserve("https://new.example.com", "code");
  expect(await source.undo(operation)).toMatchObject({ state: "cancelled", problem: expect.stringContaining("didn't answer") });
  expect([move.source.state(operation), target.target.state(operation)]).toEqual(["cancelled", "staged"]);
  up = true;
  expect(await source.undo(operation)).not.toHaveProperty("problem");
  expect(target.target.state(operation)).toBe("expired");
  expect(asked.filter((step) => step === "cancel")).toHaveLength(2);
});

it("frees the new server from a cancelled clone before it asks for another one", async () => {
  const target = installation("new");
  let up = false, stages = 0;
  const { source, move } = old({
    open: () => says(200, { identity: target.identity(), grant: "g".repeat(43), version: "1.2.3" }),
    stage: ({ operation, source: from }) => { stages += 1; return says(200, { staged: target.target.stage({ operation, source: from, expiresAt: Date.now() + 60_000, busy: () => false }) }); },
    status: ({ operation }) => says(200, { state: target.target.state(operation) }),
    cancel: ({ operation, cancel }) => {
      if (!up) return new Error("connection refused");
      target.target.cancel(operation, cancel);
      return says(200, { state: "expired" });
    },
  });
  const { operation } = await source.reserve("https://new.example.com", "code");
  await source.undo(operation);
  await expect(source.reserve("https://new.example.com", "code")).rejects.toThrow("didn't answer");
  expect(move.source.current()?.operation, "the only word that frees the new server is lost").toBe(operation);
  up = true;
  await expect(source.reserve("https://other-name.example.com", "code")).rejects.toThrow("still waited for the clone that you cancelled");
  expect([target.target.state(operation), stages]).toEqual(["expired", 1]);
});

it("tells the first new server again when the owner goes to another one", async () => {
  const first = installation("new"), second = installation("third");
  let at = first, lost = 1;
  const { source, move } = old({
    open: () => says(200, { identity: at.identity(), grant: "g".repeat(43), version: "1.2.3" }),
    stage: ({ operation, source: from }) => says(200, { staged: at.target.stage({ operation, source: from, expiresAt: Date.now() + 60_000, busy: () => false }) }),
    status: () => says(200, { state: "staged" }),
    cancel: ({ operation, cancel }) => {
      if (lost-- > 0) return new Error("connection refused");
      first.target.cancel(operation, cancel);
      return says(200, { state: "expired" });
    },
  });
  const { operation } = await source.reserve("https://new.example.com", "code");
  await source.undo(operation);
  at = second;
  const next = await source.reserve("https://third.example.com", "code");
  expect([first.target.state(operation), second.target.state(next.operation)]).toEqual(["expired", "staged"]);
  expect(move.source.state(next.operation)).toBe("reserved");
});

it("lets an owner without a settled passkey cancel, but not start a stopped server again", async () => {
  const target = installation("new");
  const { source, move } = old({
    open: () => says(200, { identity: target.identity(), grant: "g".repeat(43), version: "1.2.3" }),
    stage: ({ operation, source: from }) => says(200, { staged: target.target.stage({ operation, source: from, expiresAt: Date.now() + 60_000, busy: () => false }) }),
    status: ({ operation }) => says(200, { state: target.target.state(operation), staged: target.target.staged(operation) }),
    commit: () => new Error("lost"),
    cancel: () => new Error("lost"),
  });
  const { operation } = await source.reserve("https://new.example.com", "code");
  await source.confirm(operation);
  await expect(source.undo(operation, "Sign in with your passkey.")).rejects.toThrow("Sign in with your passkey.");
  expect(move.source.state(operation)).toBe("frozen");
  const other = old({ open: () => says(200, { identity: installation("third").identity(), grant: "g".repeat(43), version: "1.2.3" }), stage: () => new Error("lost"), status: () => new Error("lost"), cancel: () => new Error("lost") });
  await expect(other.source.reserve("https://wrong.example.com", "code")).rejects.toThrow("didn't answer");
  const reserved = other.move.source.current()!.operation;
  expect((await other.source.undo(reserved, "Sign in with your passkey."))?.state).toBe("cancelled");
});

it("keeps through silence and a restart that the new server works, and which files stay behind", async () => {
  const target = installation("new"), leftOut: boolean[] = [];
  let state = "staged", up = true;
  const answers: Parameters<typeof old>[0] = {
    open: () => says(200, { identity: target.identity(), grant: "g".repeat(43), version: "1.2.3" }),
    stage: ({ operation, source: from }) => says(200, { staged: target.target.stage({ operation, source: from, expiresAt: Date.now() + 60_000, busy: () => false }) }),
    status: ({ operation }) => up ? says(200, { state, ...(state === "staged" ? { staged: target.target.staged(operation) } : {}) }) : new Error("connection refused"),
  };
  const { source, move } = old(answers, undefined, leftOut);
  const { operation } = await source.reserve("https://new.example.com", "code");
  await source.confirm(operation, true);
  await expect.poll(() => leftOut).toEqual([true]);
  const again = old(answers, move, leftOut);
  again.source.goOn();
  await expect.poll(() => leftOut).toEqual([true, true]);
  await old(answers, move, leftOut).source.confirm(operation);
  await expect.poll(() => leftOut).toEqual([true, true, true]);
  state = "committed";
  const last = old(answers, move, leftOut);
  expect(await last.source.view()).toMatchObject({ target: "committed", committed: true, copy: null });
  await expect.poll(() => move.source.current()).toMatchObject({ committed: true });
  up = false;
  const silent = old(answers, move, leftOut);
  silent.source.goOn();
  expect(await silent.source.view()).toMatchObject({ state: "frozen", target: "unreachable", committed: true, copy: null });
  expect(silent.asked, "it went on with a copy that is done").toEqual(["status"]);
});

it("doesn't stop for a new server that can't read its data", async () => {
  const { source, move, asked } = old({ open: () => says(200, { identity: installation("new").identity(), grant: "g".repeat(43), version: "1.2.2" }) });
  await expect(source.reserve("https://new.example.com", "code")).rejects.toThrow("runs an older version of Seira");
  expect([move.source.current(), asked]).toEqual([null, ["open"]]);
});
