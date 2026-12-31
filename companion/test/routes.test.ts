import { describe, expect, it } from "vitest";

import { denyReason, isBrowserControlAccess, isCloudDesktopAccess, isCompanionNotice } from "../src/routes.ts";

const ask = (method: string, path: string, authenticated = true) =>
  denyReason({ method, path, authenticated });

const allowed = (method: string, path: string) => ask(method, path) === null;

describe("credentials", () => {
  it("lets an unpaired device pair, and do nothing else", () => {
    expect(ask("POST", "/api/pair", false)).toBeNull();
    expect(ask("GET", "/api/bots", false)).toEqual({
      status: 401,
      error: "pair this device from Remote access settings on the host computer",
    });
    expect(ask("POST", "/api/files", false)?.status).toBe(401);
  });

  it("lets anyone curl liveness — it is the unauthenticated smoke test", () => {
    expect(ask("GET", "/api/health", false)).toBeNull();
    expect(ask("POST", "/api/health", false)?.status).toBe(401);
    expect(ask("GET", "/api/healthz", false)?.status).toBe(401);
  });
});

describe("what the app may do", () => {
  // Every request the phone apps make: if one fails, a phone screen is broken.
  const calls: Array<[string, string]> = [
    ["GET", "/api/health"],
    ["PUT", "/api/phones/self"],
    ["GET", "/api/phones/self/workspaces"],
    ["POST", "/api/phones/self/workspaces/switch"],
    ["GET", "/api/phones/self/workspaces/switch/0123456789abcdef0123456789abcdef"],
    ["POST", "/api/phones/self/workspaces/switch/0123456789abcdef0123456789abcdef/cancel"],
    ["GET", "/api/phones/self/jobs"],
    ["POST", "/api/phones/self/jobs/j1/result"],
    ["PUT", "/api/push/device"],
    ["GET", "/api/push/device"],
    ["DELETE", "/api/push/device"],
    ["PUT", "/api/push/activity"],
    ["GET", "/api/push/activity"],
    ["DELETE", "/api/push/activity"],
    ["GET", "/api/config"],
    ["GET", "/api/events"],
    ["GET", "/api/instances"],
    ["POST", "/api/instances/claude/claude-update"],
    ["POST", "/api/instances/claude.work/claude-update"],
    ["GET", "/api/team-map"],
    ["GET", "/api/companion/endpoints"],
    ["GET", "/api/companion/devices"],
    ["GET", "/api/people/summary"],
    ["GET", "/api/bots"],
    ["POST", "/api/bots"],
    ["POST", "/api/bots/bot_123/duplicate"],
    ["PATCH", "/api/bots/bot_123"],
    ["DELETE", "/api/bots/bot_123"],
    ["PUT", "/api/bots/order"],
    ["POST", "/api/sidebar-sections"],
    ["PATCH", "/api/sidebar-sections"],
    ["GET", "/api/sidebar-sections/paused"],
    ["POST", "/api/sidebar-sections/paused"],
    ["POST", "/api/bots/bot_123/messages"],
    ["PATCH", "/api/bots/bot_123/cards/msg_2"],
    ["POST", "/api/bots/bot_123/respond"],
    ["POST", "/api/bots/bot_123/interrupt"],
    ["DELETE", "/api/bots/bot_123/queue/queue_1"],
    ["POST", "/api/bots/bot_123/queue/queue_1/steer"],
    ["POST", "/api/bots/bot_123/read"],
    ["POST", "/api/bots/bot_123/always-allow"],
    ["POST", "/api/bots/bot_123/messages/msg_2/edit"],
    ["GET", "/api/bots/bot_123/overview"],
    ["GET", "/api/bots/bot_123/activity"],
    ["GET", "/api/bots/bot_123/mcp-servers"],
    ["GET", "/api/team-memory"],
    ["POST", "/api/team-memory"],
    ["PATCH", "/api/team-memory/entry_1"],
    ["DELETE", "/api/team-memory/entry_1"],
    ["POST", "/api/bots/bot_123/active-branch"],
    ["POST", "/api/bots/bot_123/compact"],
    ["POST", "/api/bots/bot_123/context"],
    ["POST", "/api/bots/bot_123/start-fresh"],
    ["POST", "/api/bots/bot_123/setup-request"],
    ["DELETE", "/api/bots/bot_123/setup-request"],
    ["POST", "/api/bots/bot_123/task-suggestions"],
    ["POST", "/api/bots/bot_123/tasks"],
    ["POST", "/api/bots/bot_123/tasks/th_1"],
    ["PATCH", "/api/bots/bot_123/tasks/th_1"],
    ["DELETE", "/api/bots/bot_123/tasks/th_1"],
    ["GET", "/api/trash"],
    ["POST", "/api/bots/bot_123/tasks/th_1/restore"],
    ["POST", "/api/groups/room-1/tasks/th_1/restore"],
    ["PATCH", "/api/bots/bot_123/profile"],
    ["PATCH", "/api/bots/bot_123/model"],
    ["POST", "/api/bots/bot_123/avatar/generate"],
    ["POST", "/api/bots/bot_123/computer/join"],
    ["POST", "/api/bots/bot_123/secret-cards/message_1/provide"],
    ["POST", "/api/bots/bot_123/computer/control"],
    ["POST", "/api/bots/bot_123/computer/screenshot"],
    ["POST", "/api/bots/bot_123/computer/viewer-close"],
    ["POST", "/api/bots/bot_123/local-computer/screenshot"],
    ["POST", "/api/bots/bot_123/local-computer/join"],
    ["POST", "/api/groups/room-1/messages"],
    ["POST", "/api/groups/room-1/interrupt"],
    ["DELETE", "/api/groups/room-1/queue/queue_1"],
    ["POST", "/api/groups/room-1/queue/queue_1/steer"],
    ["POST", "/api/groups/room-1/read"],
    ["POST", "/api/groups/room-1/tasks"],
    ["POST", "/api/groups/room-1/tasks/th_1"],
    ["PATCH", "/api/groups/room-1/tasks/th_1"],
    ["DELETE", "/api/groups/room-1/tasks/th_1"],
    ["GET", "/api/threads/th_1/messages"],
    ["GET", "/api/threads/th_1/messages/msg_2/image"],
    ["GET", "/api/threads/th_1/messages/msg_2/tool"],
    ["GET", "/api/threads/th_1/messages/msg_2/app"],
    ["GET", "/api/threads/th_1/messages/msg_2/app/download"],
    ["POST", "/api/bots/bot_123/apps/msg_2/rpc"],
    ["POST", "/api/bots/bot_123/apps/msg_2/context"],
    ["POST", "/api/threads/th_1/messages/msg_2/file"],
    ["POST", "/api/threads/th_1/messages/msg_2/reactions"],
    ["GET", "/api/bug-reports/drafts/draft-ana-0001"],
    ["POST", "/api/bug-reports/drafts/draft-ana-0001/send"],
    ["POST", "/api/bug-reports/drafts/draft-ana-0001/dismiss"],
    ["GET", "/api/threads/th_1/export"],
    ["POST", "/api/threads/th_1/respond"],
    ["GET", "/api/search"],
    ["GET", "/api/needs-you/answered"],
    ["GET", "/api/inbox"],
    ["GET", "/api/board"],
    ["POST", "/api/board/move"],
    ["POST", "/api/board/close"],
    ["POST", "/api/todos"],
    ["GET", "/api/announcements"],
    ["GET", "/api/whiteboards"],
    ["GET", "/api/whiteboards/board_1"],
    ["GET", "/api/whiteboards/board_1/changes"],
    ["GET", "/api/whiteboards/board_1/thumbnail"],
    ["GET", "/api/whiteboards/board_1/pages/p1/svg"],
    ["GET", "/api/bots/bot_123/skills"],
    ["POST", "/api/attachments"],
    ["GET", "/api/attachments/avatar-123.webp"],
    ["GET", "/api/attachments/voice-note-1.mp3"],
    ["GET", "/api/attachments/voice-note-1.wav"],
    ["DELETE", "/api/attachments/3f2c9a1e-photo.jpg"],
    ["POST", "/api/files"],
    ["GET", "/api/tts/voices"],
    ["POST", "/api/tts/prepare"],
    ["POST", "/api/tts/speak"],
    ["POST", "/api/call/voice-preview"],
    ["POST", "/api/live/session"],
    ["POST", "/api/live/call/end"],
    ["GET", "/api/live/call"],
    ["PATCH", "/api/live/settings"],
    ["GET", "/api/routines"],
    ["POST", "/api/routines"],
    ["PATCH", "/api/routines/routine_1"],
    ["DELETE", "/api/routines/routine_1"],
    ["POST", "/api/routines/routine_1/run"],
    ["POST", "/api/routine-runs/run_1/cancel"],
    ["POST", "/api/routine-runs/run_1/seen"],
    ["GET", "/api/workflows"],
    ["GET", "/api/workflows/wf_1"],
    ["GET", "/api/workflows/wf_1/runs"],
    ["PATCH", "/api/workflows/wf_1/words"],
    ["GET", "/api/workflow-runs/run_1"],
    ["POST", "/api/workflow-runs/run_1/steps/step-1/run-again"],
    // The stopped turn's "Continue when your limit resets" makes a one-time automation, like POST /api/routines.
    ["GET", "/api/limit-resets"],
    ["POST", "/api/limit-resets/continue"],
    ["GET", "/api/usage"],
    ["GET", "/api/storage"],
    ["GET", "/api/vault"],
    ["GET", "/api/connectors/catalog"],
    ["GET", "/api/connectors/connected"],
    ["GET", "/api/connectors"],
    ["POST", "/api/connectors/slack/authorize"],
    ["DELETE", "/api/connectors/slack/accounts/ca_123"],
    ["GET", "/api/bots/bot_123/connector-cards/msg_2/status"],
    ["POST", "/api/bots/bot_123/connector-cards/msg_2/authorize"],
    ["POST", "/api/bots/bot_123/connector-cards/msg_2/resume"],
    ["POST", "/api/bots/bot_123/connector-cards/msg_2/dismiss"],
    ["POST", "/api/bots/bot_123/secret-cards/msg_2/resume"],
    ["POST", "/api/bots/bot_123/secret-cards/msg_2/dismiss"],
    ["POST", "/api/bots/bot_123/secret-cards/msg_2/save"],
    ["POST", "/api/bots/bot_123/sign-in-cards/msg_3/done"],
    ["POST", "/api/bots/bot_123/sign-in-cards/msg_3/cancel"],
    ["GET", "/api/bursts/burst_1"],
    ["POST", "/api/bursts/burst_1/run"],
    ["POST", "/api/bursts/burst_1/cancel"],
    ["POST", "/api/bursts/burst_1/retry"],
    ["POST", "/api/bursts/burst_1/edit"],
    ["GET", "/api/subagent-groups/8f0f4b0e-6f0d-4b55-9d0c-3f6f4f0c2a11"],
    ["POST", "/api/subagent-groups/8f0f4b0e-6f0d-4b55-9d0c-3f6f4f0c2a11/approve"],
    ["POST", "/api/subagent-groups/8f0f4b0e-6f0d-4b55-9d0c-3f6f4f0c2a11/stop"],
    ["POST", "/api/subagent-groups/8f0f4b0e-6f0d-4b55-9d0c-3f6f4f0c2a11/message"],
    ["POST", "/api/subagent-groups/8f0f4b0e-6f0d-4b55-9d0c-3f6f4f0c2a11/follow-up"],
    ["POST", "/api/subagent-groups/8f0f4b0e-6f0d-4b55-9d0c-3f6f4f0c2a11/bring"],
    ["POST", "/api/subagent-groups/8f0f4b0e-6f0d-4b55-9d0c-3f6f4f0c2a11/discard"],
  ];

  for (const [method, path] of calls) {
    it(`allows ${method} ${path}`, () => expect(ask(method, path)).toBeNull());
  }
});

describe("what it may not", () => {
  it("requires pairing to read the Board or close a card", () => {
    expect(ask("GET", "/api/board", false)?.status).toBe(401);
    expect(ask("POST", "/api/board/close", false)?.status).toBe(401);
  });

  it("denies other Board routes and methods", () => {
    expect(ask("POST", "/api/board")?.status).toBe(404);
    expect(ask("POST", "/api/needs-you/answered")?.status).toBe(404);
    expect(ask("GET", "/api/needs-you")?.status).toBe(404);
    expect(ask("GET", "/api/board/move")?.status).toBe(404);
    expect(ask("POST", "/api/todos/t1/start")?.status).toBe(404);
    expect(ask("GET", "/api/board/close")?.status).toBe(404);
    expect(ask("POST", "/api/board/move/extra")?.status).toBe(404);
    expect(ask("POST", "/api/board/close/extra")?.status).toBe(404);
  });

  it("lets a paired phone read the inbox, and gives every other inbox request no route", () => {
    expect(ask("POST", "/api/inbox")?.status).toBe(404);
    expect(ask("GET", "/api/inbox/count")?.status).toBe(404);
    for (const path of ["read-all", "done-all", "summary", "summary/hide", "summarizer", "m_1/read", "m_1/done", "m_1/not-decision"]) {
      expect(ask("POST", `/api/inbox/${path}`)?.status, path).toBe(404);
    }
  });

  it("lets a paired phone add a todo, and gives every other todo request no route", () => {
    expect(ask("POST", "/api/todos", false)?.status).toBe(401);
    for (const [method, path] of [
      ["GET", "/api/todos"], ["PUT", "/api/todos"], ["PATCH", "/api/todos"], ["DELETE", "/api/todos"], ["post", "/api/todos"],
      ["PATCH", "/api/todos/t1"], ["DELETE", "/api/todos/t1"], ["GET", "/api/todos/t1"], ["POST", "/api/todos/t1"],
      ["POST", "/api/todos/t1/start"], ["POST", "/api/todos/t1/restore"], ["PUT", "/api/todos/picker"], ["POST", "/api/todos/picker"],
      ["POST", "/api/todos/"], ["POST", "//api/todos"], ["POST", "/api/todos%2F"], ["POST", "/api/todos/../todos/t1/start"], ["POST", "/api/todos\n"],
    ] as const) {
      expect(ask(method, path), `${method} ${path}`).toEqual({ status: 404, error: `no route: ${method} ${path}` });
    }
  });

  it("lets a paired phone read the announcements, and gives every other announcements request no route", () => {
    expect(ask("GET", "/api/announcements", false)?.status).toBe(401);
    for (const [method, path] of [
      ["POST", "/api/announcements"], ["PUT", "/api/announcements"], ["PATCH", "/api/announcements"], ["DELETE", "/api/announcements"],
      ["HEAD", "/api/announcements"], ["OPTIONS", "/api/announcements"], ["get", "/api/announcements"],
      ["POST", "/api/announcements/events"], ["GET", "/api/announcements/events"],
      ["GET", "/api/announcements/"], ["GET", "/API/announcements"], ["GET", "//api/announcements"], ["GET", "/api/announcements%2Fevents"], ["GET", "/api/announcements\n"],
    ] as const) {
      expect(ask(method, path), `${method} ${path}`).toEqual({ status: 404, error: `no route: ${method} ${path}` });
    }
  });

  it("lets a paired phone read the Trash and restore from it, and never remove a conversation for good", () => {
    const restores = ["/api/bots/bot_123/tasks/th_1/restore", "/api/groups/room-1/tasks/th_1/restore"];
    for (const [allowed, path] of [["GET", "/api/trash"], ...restores.map((path) => ["POST", path])] as Array<[string, string]>) {
      expect(ask(allowed, path, false)?.status).toBe(401);
      for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", allowed.toLowerCase()]) {
        if (method !== allowed) expect(ask(method, path), `${method} ${path}`).toEqual({ status: 404, error: `no route: ${method} ${path}` });
      }
    }
    for (const path of [
      "/api/bots/bot_123/tasks/th_1/permanent", "/api/groups/room-1/tasks/th_1/permanent",
      "/api/trash/", "/api/trash\n", "/API/trash", "/api/trash/th_1", "/api/sync/trash", "/api/sync/trash/restore",
      ...restores.flatMap((path) => [`${path}/`, `${path}\n`, `${path}/permanent`, path.replace("/th_1", "/th_1%2F..")]),
      "/api/rooms/room-1/tasks/th_1/restore",
    ]) {
      for (const method of ["GET", "POST", "PUT", "DELETE"]) expect(ask(method, path), `${method} ${path}`).toEqual({ status: 404, error: `no route: ${method} ${path}` });
    }
  });

  it("lets a paired phone read the spending totals and the space bots use, and nothing else of either", () => {
    for (const path of ["/api/usage", "/api/storage"]) {
      expect(ask("GET", path, false)?.status).toBe(401);
      for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "get"]) expect(ask(method, path), `${method} ${path}`).toEqual({ status: 404, error: `no route: ${method} ${path}` });
    }
    for (const path of [
      "/api/usage/", "/api/usage\n", "/API/usage", "/api/usage%2Ecsv", "/api/usage.csv", "/api/usage/traces", "/api/usage/traces/run_1", "/api/usage/flags",
      "/api/usage/activity", "/api/usage/annoyance", "/api/usage/annoyance/check", "/api/usage/annoyance/quote", "/api/usage/review", "/api/usage/caps",
      "/api/storage/", "/api/storage\n", "/api/storage/history", "/api/storage/history/clear", "/api/storage/cleanup", "/api/storage/bot", "/api/storage/bot/clear",
      "/api/storage/tmp/clear", "/api/bots/bot_123/storage", "/api/plan-usage/history",
    ]) {
      for (const method of ["GET", "POST", "PUT", "DELETE"]) expect(ask(method, path), `${method} ${path}`).toEqual({ status: 404, error: `no route: ${method} ${path}` });
    }
  });

  it("lets a paired phone read the Vault's names, and nothing else under it", () => {
    expect(ask("GET", "/api/vault", false)?.status).toBe(401);
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "get"]) expect(ask(method, "/api/vault"), method).toEqual({ status: 404, error: `no route: ${method} /api/vault` });
    for (const path of [
      "/api/vault/", "/api/vault\n", "/API/vault", "//api/vault", "/api/vault%2Fsecrets", "/api/vault/secrets", "/api/vault/secrets/s1", "/api/vaults",
      "/api/logins", "/api/logins/l1", "/api/logins/bitwarden", "/api/logins/1password",
    ]) {
      for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) expect(ask(method, path), `${method} ${path}`).toEqual({ status: 404, error: `no route: ${method} ${path}` });
    }
  });

  it.each(["context", "start-fresh"])("allows only a paired POST to a bot's %s route", (action) => {
    const path = `/api/bots/bot_123/${action}`;
    expect(ask("POST", path, false)?.status).toBe(401);
    expect(ask("GET", path)?.status).toBe(404);
    expect(ask("POST", `${path}/extra`)?.status).toBe(404);
  });

  it("opens a bug report draft only to read, send or close, and only for an id the harness issues", () => {
    const id = "Draft_ana-0001";
    expect(allowed("GET", `/api/bug-reports/drafts/${id}`)).toBe(true);
    expect(allowed("POST", `/api/bug-reports/drafts/${id}/send`)).toBe(true);
    expect(allowed("POST", `/api/bug-reports/drafts/${id}/dismiss`)).toBe(true);
    expect(allowed("GET", `/api/bug-reports/drafts/${"a".repeat(64)}`)).toBe(true);
    for (const [method, path] of [
      ["POST", "/api/bug-reports/drafts"],
      ["GET", "/api/bug-reports"],
      ["GET", "/api/bug-reports/drafts"],
      ["GET", "/api/bug-reports/status"],
      ["POST", "/api/bug-reports/status"],
      ["POST", "/api/bug-reports"],
      ["PUT", `/api/bug-reports/drafts/${id}`],
      ["DELETE", `/api/bug-reports/drafts/${id}`],
      ["PATCH", `/api/bug-reports/drafts/${id}`],
      ["POST", `/api/bug-reports/drafts/${id}`],
      ["GET", `/api/bug-reports/drafts/${id}/send`],
      ["GET", `/api/bug-reports/drafts/${id}/dismiss`],
      ["POST", `/api/bug-reports/drafts/${id}/edit`],
      ["POST", `/api/bug-reports/drafts/${id}/send/extra`],
      ["POST", `/api/bug-reports/drafts/${id}/send/`],
      ["GET", `/api/bug-reports/drafts/${id}/`],
      ["GET", `/api/bug-reports/drafts/${"a".repeat(7)}`],
      ["GET", `/api/bug-reports/drafts/${"a".repeat(65)}`],
      ["POST", `/api/bug-reports/drafts/${"a".repeat(7)}/send`],
      ["POST", `/api/bug-reports/drafts/${"a".repeat(65)}/dismiss`],
      ["GET", "/api/bug-reports/drafts/..%2Fconfig-0001"],
      ["GET", "/api/bug-reports/drafts/draft.ana.0001"],
      ["POST", "/api/bug-reports/drafts/draft-ana-0001/send?x=1"],
    ] as Array<[string, string]>) {
      expect(ask(method, path)?.status, `${method} ${path}`).toBe(404);
    }
  });

  it("keeps a bug report draft behind pairing and out of the notices that the companion itself sends", () => {
    for (const [method, path] of [
      ["GET", "/api/bug-reports/drafts/draft-ana-0001"],
      ["POST", "/api/bug-reports/drafts/draft-ana-0001/send"],
      ["POST", "/api/bug-reports/drafts/draft-ana-0001/dismiss"],
    ] as Array<[string, string]>) {
      expect(ask(method, path, false)?.status, `${method} ${path}`).toBe(401);
      expect(isCompanionNotice(method, path), `${method} ${path}`).toBe(false);
      expect(isCloudDesktopAccess(method, path)).toBe(false);
      expect(isBrowserControlAccess(method, path)).toBe(false);
    }
  });

  it("does not list phones to a phone", () => {
    expect(ask("GET", "/api/phones")?.status).toBe(404);
    expect(ask("DELETE", "/api/phones/companion%3Ad1")?.status).toBe(404);
  });

  it("reads whiteboards and never changes one", () => {
    for (const [method, path] of [
      ["POST", "/api/whiteboards"], ["POST", "/api/whiteboards/board_1/write"], ["POST", "/api/whiteboards/board_1/typing"],
      ["POST", "/api/whiteboards/board_1/restore"], ["PATCH", "/api/whiteboards/board_1"], ["DELETE", "/api/whiteboards/board_1"],
      ["POST", "/api/whiteboards/writes/w1/undo"], ["GET", "/api/whiteboards/board_1/write"], ["GET", "/api/whiteboards/board_1/pages/p1/svg/x"],
    ] as Array<[string, string]>) expect(ask(method, path)?.status, `${method} ${path}`).toBe(404);
  });

  it("has no team files: they are a Team Cloud's, where a phone signs in as its member", () => {
    for (const [method, path] of [
      ["GET", "/api/team-files"], ["GET", "/api/team-files/file"], ["PUT", "/api/team-files/file"],
      ["POST", "/api/team-files/folder"], ["POST", "/api/team-files/rename"], ["POST", "/api/team-files/delete"],
    ] as Array<[string, string]>) expect(ask(method, path)?.status, `${method} ${path}`).toBe(404);
  });

  it("refuses host configuration, and says where it happens", () => {
    for (const [method, path] of [
      ["PUT", "/api/config"],
      ["PATCH", "/api/config"],
      ["GET", "/api/devices"],
      ["GET", "/api/companion"],
      ["POST", "/api/local-computer/start"],
      ["POST", "/api/webhooks"],
      ["POST", "/api/webhooks/wh_1/rotate"],
      ["DELETE", "/api/connectors/gmail"],
      ["POST", "/api/teams/import"],
    ] as Array<[string, string]>) {
      const denial = ask(method, path);
      expect(denial?.status, `${method} ${path}`).toBe(403);
      expect(denial?.error, `${method} ${path}`).toMatch(/on (?:your|the host) computer/);
    }
    expect(ask("GET", "/api/devices")).toEqual({
      status: 403,
      error: "Remote access settings are managed on the host computer",
    });
    expect(ask("GET", "/api/companion")).toEqual({
      status: 403,
      error: "Remote access settings are managed on the host computer",
    });
  });

  it("reads a bot's MCP servers and nothing of MCP settings", () => {
    expect(ask("GET", "/api/bots/bot_123/mcp-servers", false)?.status).toBe(401);
    for (const [method, path] of [
      ["POST", "/api/bots/bot_123/mcp-servers"],
      ["PATCH", "/api/bots/bot_123/mcp-servers"],
      ["PUT", "/api/bots/bot_123/mcp-servers"],
      ["DELETE", "/api/bots/bot_123/mcp-servers"],
      ["GET", "/api/bots/bot_123/mcp-servers/warehouse"],
      ["GET", "/api/bots/bot_123/../mcp-servers"],
      ["GET", "/api/mcp/servers"],
      ["POST", "/api/mcp/servers"],
      ["POST", "/api/mcp/servers/import"],
      ["PATCH", "/api/mcp/servers/warehouse"],
      ["POST", "/api/mcp/servers/warehouse/test"],
      ["POST", "/api/mcp/servers/warehouse/sign-in"],
    ] as Array<[string, string]>) {
      expect(allowed(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it("reads a bot's skills and changes none of them", () => {
    expect(ask("GET", "/api/bots/bot_123/skills", false)?.status).toBe(401);
    for (const [method, path] of [
      ["POST", "/api/bots/bot_123/skills"],
      ["PUT", "/api/bots/bot_123/skills"],
      ["PATCH", "/api/bots/bot_123/skills"],
      ["DELETE", "/api/bots/bot_123/skills"],
      ["GET", "/api/bots/bot_123/skills/research"],
      ["PATCH", "/api/bots/bot_123/skills/research"],
      ["POST", "/api/bots/bot_123/skills/import"],
      ["GET", "/api/bots/bot_123/../skills"],
      ["GET", "/api/skills"],
    ] as Array<[string, string]>) {
      expect(allowed(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it("discards one uploaded file by its generated name, never a path", () => {
    expect(ask("DELETE", "/api/attachments/3f2c9a1e-photo.jpg", false)?.status).toBe(401);
    for (const path of [
      "/api/attachments",
      "/api/attachments/../config.json",
      "/api/attachments/..%2Fconfig.json",
      "/api/attachments/sub/photo.jpg",
      "/api/attachments/photo",
      "/api/attachments/.hidden",
      "/api/attachments/photo.jpg.",
    ]) {
      expect(allowed("DELETE", path), path).toBe(false);
    }
  });

  it("keeps endpoint refresh authenticated and exact-method only", () => {
    expect(ask("GET", "/api/companion/endpoints", false)?.status).toBe(401);
    expect(ask("GET", "/api/companion/endpoints")).toBeNull();
    expect(ask("POST", "/api/companion/endpoints")?.status).toBe(403);
    expect(ask("GET", "/api/companion/endpoints/extra")?.status).toBe(403);
  });

  it("lets a paired phone read the list of paired phones, and nothing else under those paths", () => {
    expect(ask("GET", "/api/companion/devices", false)?.status).toBe(401);
    expect(ask("GET", "/api/companion/devices")).toBeNull();
    const refused = { status: 403, error: "Remote access settings are managed on the host computer" };
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "get"]) expect(ask(method, "/api/companion/devices"), method).toEqual(refused);
    for (const path of [
      "/api/companion", "/api/companion/", "/api/companion/devices/", "/api/companion/devices/d1", "/api/companion/devices/d1/routes",
      "/api/companion/devices%2Fd1", "/api/companion/pairing", "/api/companion/state", "/api/companion/routes",
      "/api/devices", "/api/devices/", "/api/devices/d1", "/api/devices/d1/browser-control",
    ]) {
      for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) expect(ask(method, path), `${method} ${path}`).toEqual(refused);
    }
  });

  it("lets a paired phone read who can sign in, and keeps every change to people on the computer", () => {
    expect(ask("GET", "/api/people/summary", false)?.status).toBe(401);
    expect(ask("GET", "/api/people/summary")).toBeNull();
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "get"]) expect(allowed(method, "/api/people/summary"), method).toBe(false);
    for (const path of [
      "/api/people", "/api/people/", "/api/people/summary/", "/api/people/summary/x", "/api/people/summary?full=1", "/api/people%2Fsummary",
      "/api/people/plan", "/api/people/plan/key", "/api/people/plan/remove", "/api/people/invite", "/api/auth/sessions",
    ]) {
      for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) expect(allowed(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it("keeps every change to a workflow but its words on the computer", () => {
    for (const [method, path] of [
      ["POST", "/api/workflows"],
      ["POST", "/api/workflows/from-start"],
      ["PATCH", "/api/workflows/wf_1"],
      ["PATCH", "/api/workflows/wf_1/words/"],
      ["PATCH", "/api/workflows/wf_1/words/step-1"],
      ["PATCH", "/api/workflows/wf_1%2Fwords"],
      ["PATCH", "/api/workflows/../words"],
      ["GET", "/api/workflows/wf_1/words"],
      ["POST", "/api/workflows/wf_1/words"],
      ["PUT", "/api/workflows/wf_1/words"],
      ["DELETE", "/api/workflows/wf_1/words"],
      ["DELETE", "/api/workflows/wf_1"],
      ["POST", "/api/workflows/wf_1/switch"],
      ["POST", "/api/workflows/wf_1/runs"],
      ["GET", "/api/workflows/wf_1/proposal"],
      ["DELETE", "/api/workflows/wf_1/proposal"],
      ["DELETE", "/api/workflow-runs/run_1"],
      ["POST", "/api/workflow-runs/run_1"],
      ["GET", "/api/workflow-runs/run_1/steps/step-1/run-again"],
      ["POST", "/api/workflow-runs/../steps/step-1/run-again"],
      ["GET", "/api/threads/th_1/messages/msg_2/workflow-draft"],
    ] as const) {
      expect(ask(method, path), `${method} ${path}`).toEqual({ status: 404, error: `no route: ${method} ${path}` });
    }
  });

  it("describes only refused routine operations as computer-only", () => {
    for (const [method, path] of [
      ["GET", "/api/routines/routine_1"],
      ["PUT", "/api/routines/routine_1"],
      ["POST", "/api/routines/routine_1/cancel"],
    ] as Array<[string, string]>) {
      const denial = ask(method, path);
      expect(denial, `${method} ${path}`).toEqual({
        status: 403,
        error: "this routine operation is only available on your computer",
      });
    }
    expect(ask("GET", "/api/routines")).toBeNull();
    expect(ask("POST", "/api/routines/routine_1/run")).toBeNull();
  });

  it("keeps the unpaired-phone notice for the companion alone", () => {
    expect(ask("POST", "/api/live/device-revoked")?.status).toBe(404);
    expect(ask("POST", "/api/live/device-revoked", false)?.status).toBe(401);
    expect(isCompanionNotice("POST", "/api/live/device-revoked")).toBe(true);
    expect(isCompanionNotice("GET", "/api/live/device-revoked")).toBe(false);
    expect(isCompanionNotice("POST", "/api/live/device-revoked/x")).toBe(false);
    expect(isCompanionNotice("POST", "/api/live/call/end")).toBe(false);
  });

  it("denies the peer-agent endpoints exist at all", () => {
    expect(ask("GET", "/api/internal/peers")?.status).toBe(404);
    expect(ask("POST", "/api/internal/ask-bot")?.status).toBe(404);
  });

  it("does not serve the desktop UI", () => {
    expect(ask("GET", "/")?.status).toBe(404);
    expect(ask("GET", "/index.html")?.status).toBe(404);
  });

  it("opens and previews only an explicitly granted cloud viewer", () => {
    expect(allowed("POST", "/api/bots/bot_123/computer/join")).toBe(true);
    expect(allowed("POST", "/api/bots/bot_123/computer/control")).toBe(true);
    expect(allowed("POST", "/api/bots/bot_123/computer/screenshot")).toBe(true);
    expect(allowed("POST", "/api/bots/bot_123/computer/viewer-close")).toBe(true);
    expect(allowed("GET", "/api/bots/bot_123/computer")).toBe(false);
    expect(allowed("GET", "/api/bots/bot_123/computer/control")).toBe(false);
    expect(allowed("GET", "/api/bots/bot_123/computer/viewer-close")).toBe(false);
    expect(allowed("POST", "/api/bots/bot_123/computer/provision")).toBe(false);
    expect(allowed("POST", "/api/bots/bot_123/computer/sleep")).toBe(false);
    expect(allowed("POST", "/api/bots/bot_123/computer/exec")).toBe(false);
  });

  it("previews a Local VM without reaching its lifecycle", () => {
    expect(allowed("POST", "/api/bots/bot_123/local-computer/screenshot")).toBe(true);
    expect(isCloudDesktopAccess("POST", "/api/bots/bot_123/local-computer/screenshot")).toBe(true);
    expect(allowed("GET", "/api/bots/bot_123/local-computer/screenshot")).toBe(false);
    expect(allowed("GET", "/api/bots/bot_123/local-computer")).toBe(false);
    for (const action of ["run", "stop", "remove"]) {
      expect(allowed("POST", `/api/bots/bot_123/local-computer/${action}`)).toBe(false);
    }
    expect(allowed("POST", "/api/local-computer/screenshot")).toBe(false);
  });

  it("joins a Local VM's live desktop only behind computer access", () => {
    expect(allowed("POST", "/api/bots/bot_123/local-computer/join")).toBe(true);
    expect(isCloudDesktopAccess("POST", "/api/bots/bot_123/local-computer/join")).toBe(true);
    expect(allowed("GET", "/api/bots/bot_123/local-computer/join")).toBe(false);
    expect(allowed("POST", "/api/local-computer/join")).toBe(false);
  });

  it("allows only the exact encrypted credential submission verb", () => {
    expect(allowed("POST", "/api/bots/bot_123/secret-cards/message_1/provide")).toBe(true);
    expect(allowed("GET", "/api/bots/bot_123/secret-cards/message_1/provide")).toBe(false);
    expect(allowed("POST", "/api/bots/bot_123/secret-cards/message_1/provided")).toBe(false);
    expect(allowed("POST", "/api/bots/bot_123/secret-cards/message_1/provide/extra")).toBe(false);
  });

  it("allows a typed custom secret only through the exact save verb", () => {
    expect(allowed("POST", "/api/bots/bot_123/secret-cards/message_1/save")).toBe(true);
    expect(allowed("GET", "/api/bots/bot_123/secret-cards/message_1/save")).toBe(false);
    expect(allowed("POST", "/api/bots/bot_123/secret-cards/message_1/save/extra")).toBe(false);
    expect(allowed("POST", "/api/bots/bot_123/secret-cards/message_1/saved")).toBe(false);
  });

  it("allows a path only for the methods it was allowed for", () => {
    expect(allowed("GET", "/api/bots")).toBe(true);
    expect(allowed("DELETE", "/api/bots")).toBe(false);
    expect(allowed("POST", "/api/threads/th_1/messages")).toBe(false);
    expect(allowed("GET", "/api/threads/th_1/messages/msg_2/file")).toBe(false);
    expect(allowed("POST", "/api/threads/th_1/messages/msg_2/file/extra")).toBe(false);
    expect(allowed("GET", "/api/groups/room-1")).toBe(false);
    expect(allowed("GET", "/api/bots/bot_123")).toBe(false);
    expect(allowed("POST", "/api/bots/bot_123")).toBe(false);
    expect(allowed("PUT", "/api/bots/bot_123")).toBe(false);
    expect(allowed("PATCH", "/api/bots/bot_123/extra")).toBe(false);
    expect(allowed("PATCH", "/api/bots/bot_123/../other")).toBe(false);
    expect(ask("PATCH", "/api/bots/bot_123", false)?.status).toBe(401);
    expect(allowed("GET", "/api/bots/bot_123/model")).toBe(false);
    expect(allowed("POST", "/api/bots/bot_123/model")).toBe(false);
    expect(allowed("PATCH", "/api/bots/bot_123/model/extra")).toBe(false);
    expect(allowed("POST", "/api/bots/bot_123/overview")).toBe(false);
    expect(allowed("GET", "/api/bots/bot_123/overview/extra")).toBe(false);
    expect(allowed("PATCH", "/api/bots/bot_123/profile/execution-policy")).toBe(false);
    expect(allowed("GET", "/api/sidebar-sections")).toBe(false);
    expect(ask("PATCH", "/api/sidebar-sections", false)?.status).toBe(401);
    expect(allowed("PUT", "/api/sidebar-sections")).toBe(false);
    expect(allowed("DELETE", "/api/sidebar-sections")).toBe(false);
    expect(allowed("PATCH", "/api/sidebar-sections/extra")).toBe(false);
    expect(allowed("POST", "/api/sidebar-sections/extra")).toBe(false);
    for (const method of ["GET", "POST"]) {
      expect(ask(method, "/api/sidebar-sections/paused", false)?.status).toBe(401);
      expect(allowed(method, "/api/sidebar-sections/paused/extra")).toBe(false);
      expect(allowed(method, "/api/sidebar-sections/paused/")).toBe(false);
      expect(allowed(method, "/api/paused")).toBe(false);
    }
    for (const method of ["PUT", "PATCH", "DELETE"]) expect(allowed(method, "/api/sidebar-sections/paused")).toBe(false);
    expect(allowed("PUT", "/api/config")).toBe(false);
    expect(allowed("GET", "/api/attachments/../config.json")).toBe(false);
    expect(allowed("GET", "/api/files")).toBe(false);
    expect(allowed("POST", "/api/files/anything")).toBe(false);
    expect(allowed("GET", "/api/routine-runs/run_1/cancel")).toBe(false);
    expect(allowed("POST", "/api/routine-runs/run_1/retry")).toBe(false);
    expect(allowed("DELETE", "/api/connectors/slack")).toBe(false);
    expect(allowed("GET", "/api/connectors/connected/all")).toBe(false);
    expect(allowed("DELETE", "/api/connectors/slack/accounts/ca_123")).toBe(true);
    expect(allowed("DELETE", "/api/connectors/slack/accounts/../gmail")).toBe(false);
    expect(allowed("POST", "/api/bots/bot_123/secret-cards/msg_2/provided")).toBe(false);
    expect(allowed("POST", "/api/bots/bot_123/sign-in-cards/msg_3/resume")).toBe(false);
    expect(allowed("GET", "/api/bots/bot_123/sign-in-cards/msg_3/done")).toBe(false);
    expect(allowed("PATCH", "/api/groups/room-1")).toBe(false);
    expect(allowed("GET", "/api/limit-resets/continue")).toBe(false);
    expect(allowed("DELETE", "/api/limit-resets/continue")).toBe(false);
    expect(allowed("GET", "/api/limit-resets/x")).toBe(false);
    expect(allowed("POST", "/api/limit-resets/release")).toBe(false);
    expect(allowed("POST", "/api/limit-resets/after-reset")).toBe(false);
    expect(allowed("POST", "/api/bursts/burst_1")).toBe(false);
    expect(allowed("GET", "/api/bursts/burst_1/run")).toBe(false);
    expect(allowed("POST", "/api/bursts/burst_1/delete")).toBe(false);
    expect(allowed("POST", "/api/bursts/../run")).toBe(false);
    expect(allowed("POST", "/api/internal/bursts")).toBe(false);
    const group = "/api/subagent-groups/8f0f4b0e-6f0d-4b55-9d0c-3f6f4f0c2a11";
    for (const [method, path] of [["POST", group], ["GET", `${group}/approve`], ["POST", `${group}/run`], ["PUT", "/api/subagent-groups/models"], ["POST", "/api/subagent-groups/../approve"], ["POST", "/api/internal/subagent-groups"]] as const) {
      expect(allowed(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it("lets a phone update Claude Code and change nothing else about engines", () => {
    for (const [method, path] of [
      ["GET", "/api/instances/claude/claude-update"],
      ["POST", "/api/instances/../claude-update"],
      ["POST", "/api/instances/.../claude-update"],
      ["POST", "/api/instances/%2e%2e/claude-update"],
      ["PATCH", "/api/instances/claude"],
    ] as Array<[string, string]>) {
      expect(allowed(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it("allows only the four Live call routes, never the key", () => {
    expect(ask("POST", "/api/live/summary")?.status).toBe(404);
    expect(ask("PUT", "/api/config")?.status).toBe(403);
    expect(allowed("PUT", "/api/live/settings")).toBe(false);
    expect(allowed("GET", "/api/live/settings")).toBe(false);
    expect(allowed("GET", "/api/live/session")).toBe(false);
    expect(allowed("POST", "/api/live/call")).toBe(false);
    expect(allowed("POST", "/api/live/call/end/extra")).toBe(false);
  });

  it("allows an app's document, rpc and context and nothing else of apps", () => {
    for (const [method, path] of [
      ["POST", "/api/threads/th_1/messages/msg_2/app"],
      ["GET", "/api/bots/bot_123/apps/msg_2/rpc"],
      ["GET", "/api/bots/bot_123/apps/msg_2/context"],
      ["POST", "/api/bots/bot_123/apps/msg_2"],
      ["POST", "/api/bots/bot_123/apps/msg_2/delete"],
      ["POST", "/api/bots/bot_123/apps/msg_2/rpc/extra"],
      ["POST", "/api/bots/bot_123/apps/../rpc"],
      ["GET", "/api/threads/th_1/messages/msg_2/app/../../../config"],
    ] as const) expect(allowed(method, path), `${method} ${path}`).toBe(false);
  });

  it("reads a bot's Data and nothing that runs, changes or exports it", () => {
    expect(allowed("GET", "/api/bots/bot_123/data")).toBe(true);
    expect(allowed("POST", "/api/bots/bot_123/data/page")).toBe(true);
    expect(allowed("GET", "/api/bots/bot_123/data/cards/c_2/image")).toBe(true);
    for (const [method, path] of [
      ["POST", "/api/bots/bot_123/data/run"],
      ["POST", "/api/bots/bot_123/data/cancel"],
      ["POST", "/api/bots/bot_123/data/export"],
      ["PATCH", "/api/bots/bot_123/data/cards/c_2"],
      ["DELETE", "/api/bots/bot_123/data/cards/c_2"],
      ["GET", "/api/bots/bot_123/data/tables/orders/stats"],
      ["POST", "/api/bots/bot_123/data"],
      ["GET", "/api/bots/bot_123/data/page"],
      ["GET", "/api/bots/bot_123/data/cards/../../config"],
      ["GET", "/api/bots/bot_123/data/cards/c_2/image/extra"],
    ] as const) expect(ask(method, path)?.status, `${method} ${path}`).toBe(404);
    expect(ask("GET", "/api/bots/bot_123/data", false)?.status).toBe(401);
  });

  it("lets a paired phone delete one bot, and nothing beside it", () => {
    expect(allowed("DELETE", "/api/bots/bot_123")).toBe(true);
    expect(allowed("DELETE", "/api/bots")).toBe(false);
    expect(allowed("DELETE", "/api/bots/bot_123/extra")).toBe(false);
    expect(allowed("DELETE", "/api/bots/../config")).toBe(false);
    expect(allowed("GET", "/api/bots/bot_123")).toBe(false);
    expect(ask("DELETE", "/api/bots/bot_123", false)?.status).toBe(401);
  });

  it("is not fooled by a prefix", () => {
    expect(allowed("GET", "/api/bots/bot_123/computer")).toBe(false);
    expect(allowed("GET", "/api/botsandthensome")).toBe(false);
    expect(allowed("GET", "/api/events/all")).toBe(false);
    expect(allowed("GET", "/api/threads/th_1/messages/msg_2/image/../../../config")).toBe(false);
    expect(allowed("GET", "/api/bots%2f..%2fwebhooks")).toBe(false);
  });

  it("denies a route it has never heard of", () => {
    for (const path of [
      "/api/whatever-ships-next",
      "/api/bots/bot_123/some-new-verb",
      "/api/secrets",
    ]) {
      expect(allowed("GET", path), path).toBe(false);
      expect(allowed("POST", path), path).toBe(false);
      expect(allowed("DELETE", path), path).toBe(false);
    }
  });
});

describe("browser control", () => {
  it("allows the live stream and the action channel, and nothing else under browser/", () => {
    expect(allowed("GET", "/api/bots/b1/browser/live")).toBe(true);
    expect(allowed("POST", "/api/bots/b1/browser/action")).toBe(true);
    expect(allowed("POST", "/api/bots/b1/browser/live")).toBe(false);
    expect(allowed("GET", "/api/bots/b1/browser/action")).toBe(false);
    expect(allowed("POST", "/api/bots/b1/browser/restart")).toBe(false);
    expect(allowed("GET", "/api/bots/b1/browser")).toBe(false);
  });

  it("classifies exactly the two routes as needing the browser capability", () => {
    expect(isBrowserControlAccess("GET", "/api/bots/b1/browser/live")).toBe(true);
    expect(isBrowserControlAccess("POST", "/api/bots/b1/browser/action")).toBe(true);
    expect(isBrowserControlAccess("GET", "/api/bots/b1/messages")).toBe(false);
    expect(isBrowserControlAccess("POST", "/api/bots/b1/computer/join")).toBe(false);
    expect(isCloudDesktopAccess("GET", "/api/bots/b1/browser/live")).toBe(false);
  });

  it("anchors the bot id so a traversal cannot reach another route", () => {
    expect(allowed("GET", "/api/bots/b1/browser/live/../../config")).toBe(false);
    expect(allowed("GET", "/api/bots/b1/browser/live?x=1")).toBe(false);
    expect(isBrowserControlAccess("GET", "/api/bots/b1/browser/live/extra")).toBe(false);
  });
});

describe("the read of a workspace switch", () => {
  it("is one GET below the switch route, next to its cancel, and nothing else below it", () => {
    const base = "/api/phones/self/workspaces/switch";
    expect(allowed("GET", `${base}/0123456789abcdef0123456789abcdef`)).toBe(true);
    for (const [method, path] of [["POST", `${base}/0123456789abcdef0123456789abcdef`], ["DELETE", `${base}/x`], ["GET", `${base}/`], ["GET", `${base}/a/b`], ["GET", `${base}/x/more`], ["GET", `${base}/x/cancel`], ["POST", `${base}/x/y/cancel`], ["POST", `${base}/x/cancel/more`]] as const) {
      expect(ask(method, path)?.status, `${method} ${path}`).toBe(404);
    }
    expect(ask("GET", `${base}/x`, false)?.status).toBe(401);
  });
});
