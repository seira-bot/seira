import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { DocumentFrame } from "../../shared/document.ts";
import type { InternalTriggerContext } from "../app-trigger-host.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { RouteContext } from "../routes/table.ts";
import { createDocuments } from "./document-wiring.ts";

let dir = "";
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("documents in a chat", () => {
  it("shows a bot's run of changes to one document as one card, and starts a new card after anything else is said", async () => {
    dir = mkdtempSync(join(tmpdir(), "documents-"));
    const messages: Array<Record<string, any>> = [];
    const frames: DocumentFrame[] = [];
    const docs = createDocuments({
      dataDir: dir, emit: (frame) => void frames.push(frame), visible: () => ({}) as VisibleSet, person: () => "p", language: () => "en",
      store: {
        botByThread: () => ({ id: "scout" }) as never, groupByThread: () => undefined,
        messagesFor: () => messages as never,
        appendMessage: (_thread: string, message: Record<string, any>) => { const row = { id: `m${messages.length}`, ...message }; messages.push(row); return row as never; },
        patchMessage: (_thread: string, id: string, patch: Record<string, any>) => { Object.assign(messages.find((one) => one.id === id)!, patch); return true as never; },
      } as never,
    });
    const context = { from: { id: "scout", name: "Scout", color: "blue" }, threadId: "t1", ownsThread: () => true, guestDriven: false, outsideDriven: () => false, canCommit: () => true } as unknown as InternalTriggerContext;
    const send = async (body: Record<string, unknown>) => {
      let answer: any;
      await docs.agentRoutes(context)({
        req: {} as IncomingMessage, res: {} as ServerResponse, url: new URL("http://x/api/internal/document"), path: "/api/internal/document", method: "POST", auth: {} as RequestAuth,
        readBody: (async () => body) as RouteContext["readBody"], json: ((_res: ServerResponse, _status: number, sent: unknown) => { answer = sent; }) as RouteContext["json"],
      });
      return answer;
    };
    const id = (await send({ action: "create", title: "Brief" })).document.id as string;
    await send({ action: "write", documentId: id, seq: 0, ops: [{ op: "insert", block: { type: "paragraph", text: "a" } }] });
    await send({ action: "write", documentId: id, seq: 1, ops: [{ op: "insert", block: { type: "paragraph", text: "b" } }, { op: "update", id: "b1", set: { text: "A" } }] });
    expect(messages.map((one) => one.text)).toEqual(["Updated the document “Brief”: 2 added, 1 changed, 0 removed."]);
    messages.push({ id: "said", role: "user", text: "thanks" });
    await send({ action: "write", documentId: id, seq: 2, ops: [{ op: "delete", id: "b2" }] });
    expect(messages.map((one) => one.text)).toEqual(["Updated the document “Brief”: 2 added, 1 changed, 0 removed.", "thanks", "Updated the document “Brief”: 0 added, 0 changed, 1 removed."]);
    expect(messages[2]!.documentCard).toEqual({ documentId: id, title: "Brief", seq: 3, added: 0, changed: 0, removed: 1 });
    expect(frames.at(-1)).toEqual({ kind: "document.changed", documentId: id, threadId: "t1", documentSeq: 3 });
    docs.store.close();
  });
});
