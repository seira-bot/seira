import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { flushDecisionLog } from "../decision-log.ts";
import { createOutboundHold } from "../outbound-hold.ts";
import { OutboundRequestService } from "../outbound-requests.ts";
import { fakeGithubRest } from "../testing/fake-github-rest.ts";
import { quoteForReview } from "./review.ts";
import { createGithubHost, type GithubHostDeps } from "./host.ts";
import { createGithubStore } from "./store.ts";
import type { GithubToolResult } from "./tools.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) { await flushDecisionLog(dir); rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

type Card = { subtitle: string; requestId: string; outboundRequest: { publicRepo?: string; app: string; tool: string }; options: string[] };

/** The write path as the app wires it: the host, the real hold and request service, and the fake GitHub server. */
function wired(repoPrivate: boolean) {
  const dataDir = mkdtempSync(join(tmpdir(), "seira-github-card-")); dirs.push(dataDir);
  const store = createGithubStore(dataDir);
  store.write({
    version: 1, ownerLabel: "Rama",
    accounts: [{ installationId: 1, login: "acme", type: "Organization", repositorySelection: "all", suspended: false, repositories: [{ id: 10, name: "web", fullName: "acme/web", private: repoPrivate, defaultBranch: "main" }] }],
    pending: [], bots: { b1: { repos: [{ installationId: 1, repositoryId: 10, fullName: "acme/web", level: "write" }], askBeforeBigChanges: false, ownBranchesOnly: true } },
  } as never);
  const rest = fakeGithubRest("acme/web", { files: { "README.md": "hello" }, repoPrivate, repoId: 10 });
  const bot = { id: "b1", name: "Ada", color: "green" as const, notifications: true };
  const cards: Array<{ threadId: string; card: Card }> = [];
  const outboundRequests = new OutboundRequestService();
  const hold = createOutboundHold({
    store: { appendMessage: (threadId: string, message: { card: Card }) => { cards.push({ threadId, card: message.card }); return { ...message, id: `m${cards.length}` }; }, bot: () => bot, messagesFor: () => [], patchMessage: () => null, setActivity: () => null, setTaskActivity: () => null, taskByThread: () => ({ busy: true }) } as never,
    dataDir, outboundRequests, holdMs: 60_000, connectorThread: () => ({ group: undefined }), activeGroupTurnForBot: () => null, notify: () => {},
  });
  const ask: GithubHostDeps["ask"] = ({ threadId, tool, arguments: args, review, active }) =>
    hold.hold({ bot, threadId, tool, calls: [{ slug: tool, arguments: args, ...(review ? { review: review.text } : {}) }], opaque: false, fullAccess: false, always: true, ...(review?.publicRepo ? { publicRepo: review.publicRepo } : {}), active });
  const host = createGithubHost({ store, broker: { mintToken: async () => ({ token: "ghs_fake_token_3", expiresAt: Date.now() + 3_600_000 }) }, dataDir, cfg: () => ({ features: {} }), bot: () => ({ id: "b1", name: "Ada" }), ask, markOutside: () => {}, env: { SEIRA_GITHUB_APP: "1" }, fetch: rest.fetch });
  let live = true;
  const send = (args: Record<string, unknown>) => host.handle({ method: "tools/call", params: { name: "GITHUB_APP_CREATE_COMMENT", arguments: args } }, { botId: "b1", threadId: "t1" }, () => { if (!live) throw new Error("stopped"); }) as Promise<GithubToolResult>;
  /** The approval route: it settles the held request by its id. */
  const answer = (behavior: "allow" | "deny") => outboundRequests.resolve({ threadId: "t1", requestId: cards[0]!.card.requestId, behavior });
  const waitForCard = () => vi.waitFor(() => { expect(cards).toHaveLength(1); });
  const posts = () => rest.requests.filter((request) => request.method === "POST");
  return { send, answer, waitForCard, cards, posts, stop: () => { live = false; } };
}

const LONG = Array.from({ length: 120 }, (_, index) => `Line ${index}: a fictional status note, 192.168.213.7 stays masked.\n`).join("");
const MASKED = LONG.split("192.168.213.7").join("«private address»");
const ARGS = { repo: "acme/web", number: 1, body: LONG };

describe("the card of a write to a public repository", () => {
  it("carries the whole final text and the destination, and sends exactly those bytes after Allow", async () => {
    const { send, answer, waitForCard, cards, posts } = wired(false);
    expect(LONG.length).toBeGreaterThan(5000);
    const pending = send(ARGS);
    await waitForCard();
    const { card } = cards[0]!;
    expect(card.options).toEqual(["Allow", "Deny"]);
    expect(card.outboundRequest).toMatchObject({ publicRepo: "acme/web", app: "GitHub" });
    expect(card.subtitle).toContain("Repository: acme/web");
    expect(card.subtitle).toContain("Comment on: #1");
    expect(card.subtitle).toContain(quoteForReview(MASKED));
    expect(card.subtitle).not.toContain("truncated");
    expect(posts()).toEqual([]);
    expect(answer("allow")).toEqual({ claimed: true, state: "allowed" });
    expect((await pending).isError).toBeUndefined();
    expect(posts().map((request) => request.body)).toEqual([{ body: MASKED }]);
  });

  it("sends nothing after Deny", async () => {
    const { send, answer, waitForCard, posts } = wired(false);
    const pending = send(ARGS);
    await waitForCard();
    answer("deny");
    expect((await pending).isError).toBe(true);
    expect(posts()).toEqual([]);
  });

  it("sends nothing when the conversation stops during the question", async () => {
    const { send, answer, waitForCard, posts, stop } = wired(false);
    const pending = send(ARGS);
    await waitForCard();
    stop();
    answer("allow");
    await expect(pending).rejects.toThrow("stopped");
    expect(posts()).toEqual([]);
  });

  it("asks nothing for a private repository and sends the credential-masked text", async () => {
    const { send, cards, posts } = wired(true);
    expect((await send(ARGS)).isError).toBeUndefined();
    expect(cards).toEqual([]);
    expect(posts().map((request) => request.body)).toEqual([{ body: LONG }]);
  });
});
