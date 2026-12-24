import { expect, it } from "vitest";

import type { SubagentGroupChangesView } from "../../shared/subagent-group.ts";
import { settingsPlaceById } from "../app-settings/places.ts";
import type { GroupDecision } from "../host/subagent-group-changes.ts";
import type { ProposeResult } from "../host/subagent-groups-host.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { SubagentGroup } from "../subagent-groups/store.ts";
import { BINDING } from "../testing/provider-binding.ts";
import { createGroupProposalRoutes, createSubagentGroupActionRoutes, GROUP_REFUSAL, groupProposalRefusal, type GroupProposalDeps, type SubagentGroupActionDeps } from "./subagent-group-actions.ts";
import { PASS, type RouteContext, type RouteHandler } from "./table.ts";

const ID = "8f0f4b0e-6f0d-4b55-9d0c-3f6f4f0c2a11", auth = { kind: "loopback", scopes: ["admin", "client"] } as RequestAuth;
const plan = { id: "a", title: "Look", instructions: "Look.", job: "research", access: "none", writes: [], after: [], selection: { instanceId: "claude", model: "opus" }, approvalMode: "ask", provider: BINDING, skipped: [{ choice: { model: "x" }, reason: "signed_out" }] } as const;
const group = { version: 1, id: ID, chat: { botId: "b", threadId: "t" }, phase: "proposed", limits: { group: 3, taskMs: 1, groupMs: 2 }, digest: "d", createdAt: 5, tasks: [{ plan, status: "queued", starts: 0 }] } as unknown as SubagentGroup;

async function ask(route: RouteHandler, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any } | typeof PASS> {
  let answer!: { status: number; body: unknown };
  const passed = await route({ req: { headers }, res: {}, path, method, auth, readBody: async () => body, json: (_res: unknown, status: number, sent: unknown) => { answer = { status, body: sent }; } } as unknown as RouteContext);
  return passed === PASS ? PASS : answer;
}
const never = () => { throw new Error("must not be asked"); };
const card = (over: Partial<SubagentGroupActionDeps["groups"]> = {}, deps: Partial<SubagentGroupActionDeps> = {}) =>
  createSubagentGroupActionRoutes({ threadOf: (id) => (id === ID ? "t" : undefined), sees: () => true, ...deps, groups: { get: () => group, may: () => ({ approve: true, stop: true, changes: false }), approve: never, stopGroup: never, message: never, followUp: never, takes: () => true, changes: () => new Map(), decide: never, ...over } });
const at = `/api/subagent-groups/${ID}`;

it("shows the plan with the digest an approval names, and neither whose approval it was nor what the provider reaches", async () => {
  const approved = { ...group, phase: "delivered", approvedAt: 6, approvedBy: "p_secret", tasks: [{ ...group.tasks[0]!, status: "completed", text: "Found." }] } as SubagentGroup;
  const answer = await ask(card({ get: () => approved }), "GET", at);
  expect(answer).toEqual({ status: 200, body: {
    id: ID, botId: "b", threadId: "t", phase: "done", digest: "d", limits: group.limits, createdAt: 5, approvedAt: 6, may: { approve: true, stop: true, changes: false },
    tasks: [{ id: "a", title: "Look", instructions: "Look.", job: "research", access: "none", writes: [], after: [], selection: plan.selection, approvalMode: "ask", skipped: [{ model: "x", reason: "signed_out" }], status: "completed", text: "Found." }],
  } });
  expect(JSON.stringify(answer)).not.toMatch(new RegExp(`p_secret|${BINDING.endpoint}|${BINDING.account}`));
});

it("is not there for someone who does not see the chat, nor when they lose it while the body arrives", async () => {
  for (const [method, path] of [["GET", at], ["POST", `${at}/approve`], ["POST", `${at}/stop`], ["POST", `${at}/bring`], ["POST", `${at}/discard`]] as const) expect(await ask(card({ get: never }, { sees: () => false }), method, path, { digest: "d" })).toMatchObject({ status: 404 });
  expect(await ask(card(), "GET", at.replace("8", "9"))).toMatchObject({ status: 404 });
  let sees = true;
  const leaves = card({ approve: async () => { sees = false; return { ok: false, reason: "plan_changed" }; } }, { sees: () => sees });
  expect(await ask(leaves, "POST", `${at}/approve`, { digest: "d" })).toMatchObject({ status: 404 });
});

it("passes on every other path, the models among them, and refuses other methods", async () => {
  for (const path of ["/api/subagent-groups/models", "/api/subagent-groups", `${at}/run`, `${at}/approve/x`]) expect(await ask(card(), "GET", path)).toBe(PASS);
  for (const [method, path] of [["POST", at], ["GET", `${at}/approve`], ["DELETE", at], ["GET", `${at}/stop`], ["GET", `${at}/bring`], ["PUT", `${at}/discard`]] as const) expect(await ask(card(), method, path)).toMatchObject({ status: 405 });
});

it("hands over the digest, the task and the request itself, and asks nothing for a body that names neither", async () => {
  const asked: unknown[] = [];
  const route = card({ approve: async (...args) => { asked.push(args); return { ok: true, duplicate: false }; }, stopGroup: (...args) => { asked.push(args); return { ok: true }; } });
  for (const [action, body] of [["approve", { digest: "d" }], ["stop", { taskId: "a" }], ["stop", {}], ["stop", undefined]] as const) expect(await ask(route, "POST", `${at}/${action}`, body)).toMatchObject({ status: 200, body: { id: ID } });
  expect(asked).toEqual([[ID, "d", auth], [ID, auth, "a"], [ID, auth, undefined], [ID, auth, undefined]]);
  for (const [action, body] of [["approve", {}], ["approve", undefined], ["approve", { digest: "d", by: "p" }], ["stop", { taskId: "" }], ["stop", { task: "a" }]] as const) expect(await ask(card(), "POST", `${at}/${action}`, body)).toMatchObject({ status: 400 });
});

it("refuses the token of a bot's turn on the server's own computer before anything is asked", async () => {
  for (const [action, body] of [["approve", { digest: "d" }], ["stop", {}], ["bring", { taskId: "a" }], ["discard", { taskId: "a" }]] as const) expect(await ask(card(), "POST", `${at}/${action}`, body, { authorization: "Bearer turn-token" })).toMatchObject({ status: 403, body: { reason: "not_yours" } });
});

it("says why an approval or a stop is refused", async () => {
  for (const [reason, status] of [["not_yours", 403], ["withdrawn", 409], ["held", 409], ["plan_changed", 409], ["unreadable", 409], ["unknown", 404]] as const) {
    const answer = await ask(card({ approve: async () => ({ ok: false, reason }) }), "POST", `${at}/approve`, { digest: "d" });
    expect(answer).toMatchObject({ status, body: { error: expect.any(String), ...(status === 404 ? {} : { reason }) } });
  }
  expect(await ask(card({ approve: async () => ({ ok: false, reason: "provider_changed", tasks: [{ taskId: "a", reason: "account_changed" }] }) }), "POST", `${at}/approve`, { digest: "d" }))
    .toMatchObject({ status: 409, body: { reason: "provider_changed", tasks: [{ taskId: "a" }] } });
  expect(await ask(card({ stopGroup: () => ({ ok: false, reason: "not_yours" }) }), "POST", `${at}/stop`)).toMatchObject({ status: 403, body: { error: expect.stringContaining("or an admin") } });
  expect(await ask(card({ stopGroup: () => ({ ok: false, reason: "over" }) }), "POST", `${at}/stop`)).toMatchObject({ status: 409, body: { reason: "over" } });
  expect(await ask(card({ get: () => "unreadable" }), "GET", at)).toMatchObject({ status: 409, body: { reason: "unreadable" } });
});

it("shows the changed files of a task, and hands over which task and what to do with them", async () => {
  const kept: SubagentGroupChangesView = { state: "kept", files: 1, until: 9, list: [{ path: "a.txt", change: "changed" }] }, asked: unknown[] = [];
  const route = card({ changes: () => new Map([["a", kept]]), decide: async (...args) => { asked.push(args); return { ok: true }; } });
  expect(await ask(route, "GET", at)).toMatchObject({ status: 200, body: { tasks: [{ id: "a", changes: kept }] } });
  for (const action of ["bring", "discard"]) expect(await ask(route, "POST", `${at}/${action}`, { taskId: "a" })).toMatchObject({ status: 200, body: { id: ID } });
  expect(asked).toEqual([[ID, "a", "bring", auth], [ID, "a", "discard", auth]]);
  for (const body of [{}, undefined, { taskId: "" }, { taskId: "a", files: ["b"] }]) expect(await ask(card(), "POST", `${at}/bring`, body)).toMatchObject({ status: 400 });
});

it("names the files of a conflict, and says why changes were not brought in", async () => {
  const answer = (result: GroupDecision) => ask(card({ decide: async () => result }), "POST", `${at}/bring`, { taskId: "a" });
  expect(await answer({ ok: false, reason: "conflict", files: ["a.txt"] })).toMatchObject({ status: 409, body: { reason: "conflict", files: ["a.txt"] } });
  expect(await answer({ ok: false, reason: "not_yours" })).toMatchObject({ status: 403, body: { error: expect.stringContaining("bring in or discard") } });
  for (const [reason, status] of [["running", 409], ["no_changes", 409], ["no_writes", 409], ["folder_changed", 409], ["held", 409], ["failed", 500], ["unknown", 404]] as const) expect(await answer({ ok: false, reason })).toMatchObject({ status });
});

const proposal = (over: Partial<GroupProposalDeps> = {}) => createGroupProposalRoutes({ requireActive: () => {}, refusal: () => null, readBody: async () => ({ tasks: [] }), propose: async () => ({ ok: true, group }), ...over });
const INTERNAL = "/api/internal/subagent-groups";

it("tells the bot which tasks wait for the person, with no way to approve them", async () => {
  expect(await ask(proposal(), "POST", INTERNAL)).toEqual({ status: 201, body: { id: ID, tasks: [{ id: "a", title: "Look", instanceId: "claude", model: "opus" }] } });
  expect(await ask(proposal(), "GET", INTERNAL)).toMatchObject({ status: 405 });
  expect(await ask(proposal(), "POST", `${INTERNAL}/${ID}/approve`)).toBe(PASS);
});

it("names each problem and its task, and every model that was refused", async () => {
  const problems: Extract<ProposeResult, { reason: "problems" }> = { ok: false, reason: "problems", problems: [
    { code: "no_model", taskId: "a", refused: [{ choice: { provider: "codex", model: "gpt" }, reason: "signed_out" }, { choice: { model: "opus" }, reason: "ambiguous", matches: [{ instanceId: "claude", model: "opus" }, { instanceId: "work", model: "opus" }] }] },
    { code: "unknown_prerequisite", taskId: "b", prerequisite: "z" },
  ] };
  expect(await ask(proposal({ propose: async () => problems }), "POST", INTERNAL)).toEqual({ status: 400, body: { error: [
    'Task "a": it has no model to run on. codex / gpt: its provider is signed out; opus: more than one provider matches, so name the provider\'s instanceId (claude, work).',
    'Task "b": it waits for "z", which is not in the group.',
  ].join("\n") } });
});

it("sends the bot to the setting when the person has not allowed a model, and only then", async () => {
  const answer = async (reason: "not_approved" | "signed_out") => await ask(proposal({ propose: async () => ({ ok: false, reason: "problems", problems: [{ code: "no_model", taskId: "a", refused: [{ choice: { model: "opus" }, reason }] }] }) }), "POST", INTERNAL) as { body: { error: string } };
  expect((await answer("not_approved")).body.error).toContain("Settings → You and your bots → Models for helper tasks");
  expect((await answer("not_approved")).body.error).toContain("action show_place and place helper-models");
  expect(settingsPlaceById("helper-models")).toBeDefined();
  expect((await answer("signed_out")).body.error).not.toContain("helper-models");
});

it("stores nothing for a turn that ended or may not propose, also while the providers answered", async () => {
  expect(await ask(proposal({ refusal: () => "No.", propose: never }), "POST", INTERNAL)).toEqual({ status: 403, body: { error: "No." } });
  await expect(ask(proposal({ requireActive: () => { throw new Error("over"); }, propose: never }), "POST", INTERNAL)).rejects.toThrow("over");
  let active = true, refused: string | null = null;
  const seen: boolean[] = [];
  const route = proposal({ requireActive: () => { if (!active) throw new Error("over"); }, refusal: () => refused, propose: async (_proposal, asking) => { seen.push(asking()); active = false; seen.push(asking()); active = true; refused = "No."; seen.push(asking()); return { ok: false, reason: "not_here" }; } });
  expect(await ask(route, "POST", INTERNAL)).toEqual({ status: 403, body: { error: "No." } });
  expect(seen).toEqual([true, false, false]);
  expect(await ask(proposal({ propose: async () => ({ ok: false, reason: "held" }) }), "POST", INTERNAL)).toMatchObject({ status: 409 });
  expect(await ask(proposal({ propose: async () => ({ ok: false, reason: "waiting" }) }), "POST", INTERNAL)).toMatchObject({ status: 409, body: { error: expect.stringContaining("already wait") } });
});

it("lets only a bot's own chat with a person propose, once it is turned on", () => {
  const own = { on: true, owner: {}, outside: false, helper: false };
  expect(groupProposalRefusal(own)).toBeNull();
  expect(groupProposalRefusal({ ...own, on: false })).toBe(GROUP_REFUSAL.off);
  expect(groupProposalRefusal({ ...own, owner: { group: {} } })).toBe(GROUP_REFUSAL.room);
  expect(groupProposalRefusal({ ...own, outside: true })).toBe(GROUP_REFUSAL.outside);
  expect(groupProposalRefusal({ ...own, helper: true })).toBe(GROUP_REFUSAL.helper);
  expect(groupProposalRefusal({ ...own, owner: undefined }), "a task of a group").toContain("does not belong");
});

it("hands over the person's words without hidden characters, and nothing that could widen the approval", async () => {
  const asked: unknown[] = [];
  const route = card({ message: async (...args) => { asked.push(args); return { ok: true }; }, followUp: async (...args) => { asked.push(args); return { ok: true, groupId: "new", messageId: "line" }; } });
  expect(await ask(route, "POST", `${at}/message`, { taskId: "a", text: " Only\u200b page\r\none.\u202e " })).toMatchObject({ status: 200, body: { id: ID } });
  expect(await ask(route, "POST", `${at}/follow-up`, { taskId: "a", text: "Go on.", access: "none" })).toMatchObject({ status: 201, body: { id: ID, followUp: { groupId: "new", messageId: "line" } } });
  expect(asked).toEqual([[ID, "a", "Only page\none.", auth], [ID, { taskId: "a", text: "Go on.", access: "none" }, auth]]);
  for (const body of [undefined, {}, { taskId: "a" }, { taskId: "a", text: " \u200b " }, { text: "x" }, { taskId: "a", text: "x".repeat(4_001) }, { taskId: "a", text: "x", model: "opus" }]) expect(await ask(card(), "POST", `${at}/message`, body)).toMatchObject({ status: 400 });
  for (const more of [{ models: [{ model: "opus" }] }, { selection: plan.selection }, { provider: BINDING }, { writes: ["."] }, { approvalMode: "full" }, { limits: group.limits }, { access: "all" }]) expect(await ask(card(), "POST", `${at}/follow-up`, { taskId: "a", text: "x", ...more }), JSON.stringify(more)).toMatchObject({ status: 400 });
  for (const action of ["message", "follow-up"]) {
    expect(await ask(card(), "GET", `${at}/${action}`)).toMatchObject({ status: 405 });
    expect(await ask(card(), "POST", `${at}/${action}`, { taskId: "a", text: "x" }, { authorization: "Bearer turn-token" })).toMatchObject({ status: 403 });
    expect(await ask(card({ get: never }, { sees: () => false }), "POST", `${at}/${action}`, { taskId: "a", text: "x" })).toMatchObject({ status: 404 });
  }
});

it("says why a message or a follow-up is refused", async () => {
  for (const reason of ["ended", "not_ready", "takes_none", "not_taken", "unsure", "changed", "too_many", "held", "spend_cap"] as const)
    expect(await ask(card({ message: async () => ({ ok: false, reason }) }), "POST", `${at}/message`, { taskId: "a", text: "x" })).toMatchObject({ status: 409, body: { reason, error: expect.any(String) } });
  expect(await ask(card({ message: async () => ({ ok: false, reason: "not_yours" }) }), "POST", `${at}/message`, { taskId: "a", text: "x" })).toMatchObject({ status: 403, body: { error: expect.stringContaining("can write to them") } });
  expect(await ask(card({ followUp: async () => ({ ok: false, reason: "not_possible", problem: "signed_out" }) }), "POST", `${at}/follow-up`, { taskId: "a", text: "x" })).toMatchObject({ status: 409, body: { reason: "not_possible", problem: "signed_out" } });
  expect(await ask(card({ followUp: async () => ({ ok: false, reason: "more_access" }) }), "POST", `${at}/follow-up`, { taskId: "a", text: "x", access: "write" })).toMatchObject({ status: 409, body: { reason: "more_access" } });
});

it("shows what was written to a task, whether it takes a message now, and what a follow-up gets", async () => {
  const earlier = [{ instructions: "Count.", messages: [], result: "3" }];
  const shown = async (more: object, takes = true) => (await ask(card({ get: () => ({ ...group, phase: "running", tasks: [{ plan: { ...plan, follows: { groupId: "g", taskId: "a", earlier } }, starts: 1, messages: [{ at: 1, text: "Hi." }], ...more }] } as unknown as SubagentGroup), takes: () => takes }), "GET", at) as { body: any }).body.tasks[0];
  expect(await shown({ status: "running" })).toMatchObject({ takesMessages: true, messages: ["Hi."], earlier });
  expect(await shown({ status: "running" }, false)).toMatchObject({ takesMessages: false });
  expect(await shown({ status: "completed" })).not.toHaveProperty("takesMessages");
});
