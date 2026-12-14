import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlSeira } from "../scripts/control-seira.ts";
import { isTitleCall } from "./testing/title-call.ts";

type ChatRequest = { messages: Array<{ role: string; content?: string }>; tools?: Array<{ function: { name: string } }> };

// Verification: docs/verification/openai-tools.md, "File tools on a server".
it("gives an OpenAI API bot file tools in the folders opened to it, and nowhere else", async () => {
  const requests: ChatRequest[] = [];
  let target = "";
  const upstream = createServer(async (req, res) => {
    if (req.url === "/v1/models") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ data: [{ id: "fixture-model" }] })); return; }
    let body = "";
    for await (const chunk of req) body += chunk;
    if (!body) { res.writeHead(204).end(); return; }
    const request = JSON.parse(body) as ChatRequest;
    if (isTitleCall(request)) { res.writeHead(500).end(); return; }
    requests.push(request);
    const frame = (delta: unknown, finish: string | null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (request.messages.some((message) => message.role === "tool") || !request.tools?.some((tool) => tool.function.name === "files_write_file")) {
      res.end(frame({ content: "Finished." }, "stop") + "data: [DONE]\n\n");
    } else {
      const call = { index: 0, id: "folder-call", type: "function", function: { name: "files_write_file", arguments: JSON.stringify({ path: target, content: "verified" }) } };
      res.end(frame({ tool_calls: [call] }, "tool_calls") + "data: [DONE]\n\n");
    }
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("fixture provider address missing");
  const fixture = await launchVerificationServer();
  const folders = realpathSync(mkdtempSync(join(tmpdir(), "seira-openai-folders-")));
  const project = join(folders, "project");
  const elsewhere = join(folders, "elsewhere");
  mkdirSync(project);
  mkdirSync(elsewhere);
  const control = async (args: string[]) => await runControlSeira([...args, "--url", fixture.info.url]) as any;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", origin: fixture.info.url }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const result = await response.json() as any;
    expect(response.ok, JSON.stringify(result)).toBe(true);
    return result;
  };
  const turn = async (name: string, folderAccess: unknown) => {
    const { bot } = await control(["new-bot", "--name", name]);
    await control(["set-model", "--bot", bot.id, "--instance", "openaiCompat", "--model", "fixture-model"]);
    await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "ask", mcpServers: [], description: "Verification assistant", ...(folderAccess ? { folderAccess } : {}) });
    const before = requests.length;
    await control(["send", "--bot", bot.id, "--task", bot.activeTaskId, "--text", "Write the report."]);
    const wait = () => control(["wait", "--bot", bot.id, "--task", bot.activeTaskId, "--timeout", "20"]);
    let settled = await wait();
    const requestedApproval = settled.status === "needs-user";
    if (requestedApproval) {
      const current = (await api("GET", "/api/bots")).bots.find((item: any) => item.id === bot.id);
      const card = current.messages.find((message: any) => message.card?.requestId && !message.card.answered)?.card;
      expect(card?.requestId).toBeTruthy();
      expect(existsSync(target)).toBe(false);
      await api("POST", `/api/bots/${bot.id}/respond`, { threadId: bot.activeTaskId, requestId: card.requestId, behavior: "allow" });
      settled = await wait();
    }
    const messages = await control(["messages", "--bot", bot.id, "--task", bot.activeTaskId, "--limit", "20"]);
    return { before, settled, messages, requestedApproval };
  };
  try {
    await api("PATCH", "/api/config", { openaiCompat: { key: "synthetic-fixture-key", url: `http://127.0.0.1:${address.port}/v1`, model: "fixture-model" } });
    await api("POST", "/api/instances/openaiCompat/refresh-models", {});
    for (const starter of (await api("GET", "/api/bots")).bots) await api("PATCH", `/api/bots/${starter.id}`, { mcpServers: [] });
    const access = { limited: true, folders: [{ path: project, write: true }] };

    target = join(project, "report.txt");
    const inside = await turn("Folder writer", access);
    expect(requests[inside.before]!.tools?.map((tool) => tool.function.name)).toContain("files_write_file");
    expect(inside.requestedApproval).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("verified");

    target = join(elsewhere, "report.txt");
    const outside = await turn("Folder outsider", access);
    expect(requests[outside.before]!.tools?.map((tool) => tool.function.name)).toContain("files_write_file");
    expect(existsSync(target)).toBe(false);
    const refusals = requests.slice(outside.before).flatMap((request) => request.messages).filter((message) => message.role === "tool");
    expect(refusals.length).toBeGreaterThan(0);
    expect(refusals.every((message) => message.content?.includes("This folder is not open to this bot."))).toBe(true);

    target = join(project, "second.txt");
    const unset = await turn("No folder setting", undefined);
    expect(requests[unset.before]!.tools?.map((tool) => tool.function.name) ?? []).not.toContain("files_write_file");
    expect(existsSync(target)).toBe(false);
  } finally {
    await fixture.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    rmSync(folders, { recursive: true, force: true });
  }
}, 120_000);
